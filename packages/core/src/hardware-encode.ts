/**
 * 可选硬件视频编码 (只用于全转码路径)。
 *
 * 为什么不能只看 `ffmpeg -encoders`: 列表里有 h264_nvenc / h264_qsv / h264_amf 不代表这台机器
 * 现在真的能初始化并编码 (没驱动 / 没设备 / 驱动版本不匹配时列表照样有)。
 *
 * 为什么不能只跑一次很小的合成帧: 能启动、能退出码 0 不代表在这台机器上真的快。
 * Windows 实测编码 2s 1080p 24fps 时 h264_qsv 要 2.2s，而同机 libx264 -preset veryfast
 * 只要 0.4s —— 只测「能退出 0」会把 QSV 选中，实际 HLS 分段每段慢 5 倍，卡住/超时。
 * 所以探测必须用贴近实际输出的代表性负载 (1920x1080 / 2s / 24fps / 与全转码相同的
 * profile/level/GOP/-force_key_frames/AAC/TS 参数) 真正编码到 pipe 并丢弃，先测同机
 * 软件 libx264 基线再测每个硬件候选；硬件必须成功产出合法 MPEG-TS，在有界超时内完成，
 * 且耗时 <= 0.8×同机软件基线才算合格。多个合格时选最快的；都不合格就回退 libx264。
 *
 * 探测异步执行、结果进程内缓存、并发调用共享同一个 in-flight Promise，不阻塞起播/详情/
 * 转码请求：请求路径只读缓存，未完成时当前会话先用软件，探测完成后的新会话再用硬编。
 * 探测失败或运行期硬编失败 -> 调用方立刻回退 libx264 并调用 markHardwareEncoderFailed，
 * 本进程后续请求不再反复尝试硬编。
 */
import { spawn, type ChildProcess } from "node:child_process";

export type HardwareEncoderId = "nvenc" | "qsv" | "amf";

export interface HardwareEncoder {
  id: HardwareEncoderId;
  /** 面向诊断面板的短标签 (不是 ffmpeg 原始错误)。 */
  label: string;
  codec: "h264_nvenc" | "h264_qsv" | "h264_amf";
}

/** 顺序即优先级 (同时作为并列最快时的稳定顺序): NVIDIA -> Intel -> AMD。 */
export const HARDWARE_ENCODERS: readonly HardwareEncoder[] = [
  { id: "nvenc", label: "NVIDIA NVENC", codec: "h264_nvenc" },
  { id: "qsv", label: "Intel QSV", codec: "h264_qsv" },
  { id: "amf", label: "AMD AMF", codec: "h264_amf" },
];

/** 单项探测的硬超时上限 (有界, 3s 落在合理 2–5s 区间; 慢编码器/坏驱动不得拖住探测)。 */
export const DEFAULT_HARDWARE_PROBE_TIMEOUT_MS = 3000;
/** 硬件候选相对于同机软件基线的上限: 必须至少快 20% 才算「确实快于软件」。 */
export const HARDWARE_PROBE_MAX_SPEED_RATIO = 0.8;
/** 候选超时下限: 软件基线很快时也给它至少 1s, 但 QSV 2.2s 这类慢编码器会在 1s 被拒绝。 */
export const HARDWARE_PROBE_MIN_CANDIDATE_TIMEOUT_MS = 1000;

/** 代表性探测负载: 1920x1080、2 秒、24fps (48 帧), 与全转码实际输出同一包线。 */
export const HARDWARE_PROBE_WIDTH = 1920;
export const HARDWARE_PROBE_HEIGHT = 1080;
export const HARDWARE_PROBE_FPS = 24;
export const HARDWARE_PROBE_DURATION_SEC = 2;
export const HARDWARE_PROBE_SEGMENT_SEC = 2;
export const HARDWARE_PROBE_SOURCE = `testsrc2=size=${HARDWARE_PROBE_WIDTH}x${HARDWARE_PROBE_HEIGHT}:rate=${HARDWARE_PROBE_FPS}:duration=${HARDWARE_PROBE_DURATION_SEC}`;
/** 输出参数必须带强制关键帧, 否则硬编器可能不按实际分段节奏产出。 */
export const HARDWARE_PROBE_KEYFRAME_EXPR = `expr:gte(t,n_forced*${HARDWARE_PROBE_SEGMENT_SEC.toFixed(6)})`;

export function hardwareEncoderById(id: string | null | undefined): HardwareEncoder | null {
  if (!id) return null;
  return HARDWARE_ENCODERS.find((encoder) => encoder.id === id || encoder.codec === id) ?? null;
}

/**
 * 硬件编码器私有参数 (只描述码率/质量取舍, 不包含 profile/level/pix_fmt/GOP/
 * 音频/容器参数 —— 那些与软件路径共用构建器, 保证输出仍落在同一浏览器/ExoPlayer 包线内)。
 */
export function hardwareVideoEncodeArgs(encoder: HardwareEncoder): string[] {
  switch (encoder.id) {
    case "nvenc":
      return [
        "-c:v",
        encoder.codec,
        "-preset",
        "p4",
        "-tune",
        "hq",
        "-rc",
        "vbr",
        "-cq",
        "23",
        "-b:v",
        "0",
      ];
    case "qsv":
      return [
        "-c:v",
        encoder.codec,
        "-preset",
        "veryfast",
        "-global_quality",
        "23",
        "-look_ahead",
        "0",
      ];
    case "amf":
      return [
        "-c:v",
        encoder.codec,
        "-usage",
        "transcoding",
        "-quality",
        "speed",
        "-rc",
        "cqp",
        "-qp_i",
        "23",
        "-qp_p",
        "23",
        "-qp_b",
        "23",
      ];
  }
}

function softwareTranscodeArgs(): string[] {
  return ["-c:v", "libx264", "-preset", "veryfast", "-crf", "23"];
}

/** 探测输出参数: 与 HLS 全转码/网页 fMP4 共享包线与关键帧参数, 只把输出放到 pipe 后丢弃。 */
function buildProbeOutputArgs(): string[] {
  return [
    "-pix_fmt",
    "yuv420p",
    "-profile:v",
    "high",
    "-level:v",
    "4.2",
    "-g",
    "48",
    "-keyint_min",
    "48",
    "-sc_threshold",
    "0",
    "-force_key_frames",
    HARDWARE_PROBE_KEYFRAME_EXPR,
    "-c:a",
    "aac",
    "-b:a",
    "128k",
    "-ac",
    "2",
    "-muxdelay",
    "0",
    "-muxpreload",
    "0",
    "-output_ts_offset",
    "1.400000",
    "-mpegts_flags",
    "+resend_headers",
    "-f",
    "mpegts",
    "pipe:1",
  ];
}

function buildProbeInputArgs(): string[] {
  return [
    "-hide_banner",
    "-loglevel",
    "error",
    "-nostdin",
    "-f",
    "lavfi",
    "-i",
    HARDWARE_PROBE_SOURCE,
    "-f",
    "lavfi",
    "-i",
    `sine=frequency=440:sample_rate=48000:duration=${HARDWARE_PROBE_DURATION_SEC}`,
    "-map",
    "0:v:0",
    "-map",
    "1:a:0?",
  ];
}

/** 硬件候选的代表性探测参数: 真实编码 2s 1080p 到 MPEG-TS pipe (丢弃), 校验实际输出。 */
export function buildHardwareProbeArgs(encoder: HardwareEncoder): string[] {
  return [...buildProbeInputArgs(), ...hardwareVideoEncodeArgs(encoder), ...buildProbeOutputArgs()];
}

/** 同机软件 libx264 基线探测参数: 除视频编码器外与硬件候选完全一致, 用于同机速度对比。 */
export function buildSoftwareBaselineProbeArgs(): string[] {
  return [...buildProbeInputArgs(), ...softwareTranscodeArgs(), ...buildProbeOutputArgs()];
}

export type HardwareProbeOutcome = "ok" | "failed" | "timeout" | "invalid-output";

export interface HardwareProbeMeasurement {
  outcome: HardwareProbeOutcome;
  durationMs: number;
}

export interface HardwareCandidateMeasurement extends HardwareProbeMeasurement {
  encoder: HardwareEncoder;
}

export interface HardwareProbeQualifyOptions {
  maxSpeedRatio?: number;
}

function normalizeSpeedRatio(value: number | undefined): number {
  if (typeof value !== "number" || !Number.isFinite(value)) return HARDWARE_PROBE_MAX_SPEED_RATIO;
  return Math.min(1, Math.max(0.05, value));
}

/** 有界探测超时: 默认 3s, 允许注入但钳在 [100ms, 10s]。 */
export function normalizeHardwareProbeTimeout(value: number | undefined): number {
  if (typeof value !== "number" || !Number.isFinite(value)) return DEFAULT_HARDWARE_PROBE_TIMEOUT_MS;
  return Math.min(10_000, Math.max(100, Math.floor(value)));
}

/**
 * 候选探测超时: 以同机软件基线为参照, 给 2× 余量并至少 1s, 但不突破总超时。
 * 这样 Windows 上软件 0.4s 时 QSV 最多等到 1s (2.2s 会立刻被判慢/超时), 慢机上软件基线
 * 更慢时候选也能得到更宽松的时间, 不把固定机器时间写死。
 */
export function computeHardwareCandidateTimeoutMs(softwareDurationMs: number, timeoutMs: number): number {
  const cappedTotal = normalizeHardwareProbeTimeout(timeoutMs);
  const base = Number.isFinite(softwareDurationMs) && softwareDurationMs > 0 ? softwareDurationMs : cappedTotal;
  const relaxed = Math.max(HARDWARE_PROBE_MIN_CANDIDATE_TIMEOUT_MS, Math.ceil(base * 2));
  return Math.max(100, Math.min(cappedTotal, relaxed));
}

/** 探测输出是否像正常 MPEG-TS: 至少有 1 个 188 字节包且同步字节 0x47 正确。 */
export function isValidHardwareProbeOutput(outputBytes: number, head: Uint8Array): boolean {
  if (!Number.isFinite(outputBytes) || outputBytes < 188) return false;
  if (head.length < 1 || head[0] !== 0x47) return false;
  if (outputBytes >= 376 && (head.length < 189 || head[188] !== 0x47)) return false;
  return true;
}

export interface HardwareProbeClassifyInput {
  spawnError?: boolean;
  timedOut?: boolean;
  exitCode?: number | null;
  signal?: string | null;
  outputBytes: number;
  outputHead: Uint8Array;
  elapsedMs: number;
  timeoutMs: number;
}

/** 把一次 ffmpeg 探测子进程结果分类 (纯函数, 便于用 fake ffmpeg 结果穷举)。 */
export function classifyHardwareProbeOutcome(input: HardwareProbeClassifyInput): HardwareProbeOutcome {
  if (input.spawnError) return "failed";
  if (input.timedOut) return "timeout";
  if (!Number.isFinite(input.elapsedMs) || input.elapsedMs < 0 || input.elapsedMs > input.timeoutMs) return "timeout";
  if (input.exitCode !== 0) return "failed";
  if (input.signal) return "failed";
  if (!isValidHardwareProbeOutput(input.outputBytes, input.outputHead)) return "invalid-output";
  return "ok";
}

/** 单个硬编候选是否合格: 自身成功完成, 且耗时 <= 0.8×同机软件基线 (留余量)。 */
export function isHardwareProbeQualified(
  baseline: HardwareProbeMeasurement | null,
  candidate: HardwareCandidateMeasurement,
  options: HardwareProbeQualifyOptions = {},
): boolean {
  if (!baseline || baseline.outcome !== "ok") return false;
  if (!Number.isFinite(baseline.durationMs) || baseline.durationMs <= 0) return false;
  if (candidate.outcome !== "ok") return false;
  if (!Number.isFinite(candidate.durationMs) || candidate.durationMs <= 0) return false;
  const ratio = normalizeSpeedRatio(options.maxSpeedRatio);
  return candidate.durationMs <= baseline.durationMs * ratio;
}

/** 从所有完全测过的候选里选最快合格硬件; 无合格返回 null (调用方回退 libx264)。 */
export function selectQualifiedHardwareEncoder(
  baseline: HardwareProbeMeasurement | null,
  candidates: readonly HardwareCandidateMeasurement[],
  options: HardwareProbeQualifyOptions = {},
): HardwareEncoder | null {
  let best: HardwareCandidateMeasurement | null = null;
  for (const candidate of candidates) {
    if (!isHardwareProbeQualified(baseline, candidate, options)) continue;
    // 严格小于: 耗时相同保留 HARDWARE_ENCODERS 原始优先级 (稳定)。
    if (!best || candidate.durationMs < best.durationMs) best = candidate;
  }
  return best?.encoder ?? null;
}

export interface HardwareProbeRunRequest {
  /** "software" 表示 libx264 同机基线。 */
  target: "software" | HardwareEncoder;
  args: string[];
  timeoutMs: number;
}

export type HardwareProbeRunner = (request: HardwareProbeRunRequest) => Promise<HardwareProbeOutcome>;
export type HardwareProbeClock = () => number;

export interface RunHardwareProbePlanInput {
  /** 可注入的探测执行器 (生产走 ffmpeg 子进程, 单测可给 fake 结果)。 */
  run: HardwareProbeRunner;
  /** 可注入时钟, 用于测量耗时 (单测无需真实等待)。 */
  clock?: HardwareProbeClock;
  timeoutMs?: number;
  maxSpeedRatio?: number;
  encoders?: readonly HardwareEncoder[];
}

export interface HardwareProbePlanResult {
  baseline: HardwareProbeMeasurement;
  candidates: HardwareCandidateMeasurement[];
  selected: HardwareEncoder | null;
}

async function safeRun(run: HardwareProbeRunner, request: HardwareProbeRunRequest): Promise<HardwareProbeOutcome> {
  try {
    return await run(request);
  } catch {
    return "failed";
  }
}

function boundedOutcome(outcome: HardwareProbeOutcome, durationMs: number, timeoutMs: number): HardwareProbeOutcome {
  if (outcome !== "ok") return outcome;
  if (!Number.isFinite(durationMs) || durationMs < 0 || durationMs > timeoutMs) return "timeout";
  return "ok";
}

/**
 * 完整探测计划 (纯逻辑, run/clock 可注入):
 *  1. 先跑同机 libx264 基线; 基线失败/超时/输出异常 -> 不测候选, 直接用软件。
 *  2. 依次测所有硬件候选 (去重由上层 in-flight 负责), 每个候选有基于基线推导的有界超时。
 *  3. 只接受成功且耗时 <= 0.8×基线的候选, 多个合格时选最快的; 否则 null。
 */
export async function runHardwareProbePlan(input: RunHardwareProbePlanInput): Promise<HardwareProbePlanResult> {
  const clock = input.clock ?? Date.now;
  const timeoutMs = normalizeHardwareProbeTimeout(input.timeoutMs);
  const encoders = input.encoders ?? HARDWARE_ENCODERS;

  const baselineStarted = clock();
  const rawBaseline = await safeRun(input.run, {
    target: "software",
    args: buildSoftwareBaselineProbeArgs(),
    timeoutMs,
  });
  const baselineElapsed = Math.max(0, clock() - baselineStarted);
  const baseline: HardwareProbeMeasurement = {
    outcome: boundedOutcome(rawBaseline, baselineElapsed, timeoutMs),
    durationMs: baselineElapsed,
  };
  if (baseline.outcome !== "ok" || baseline.durationMs <= 0) {
    return { baseline, candidates: [], selected: null };
  }

  const candidateTimeoutMs = computeHardwareCandidateTimeoutMs(baseline.durationMs, timeoutMs);
  const candidates: HardwareCandidateMeasurement[] = [];
  for (const encoder of encoders) {
    const started = clock();
    const raw = await safeRun(input.run, {
      target: encoder,
      args: buildHardwareProbeArgs(encoder),
      timeoutMs: candidateTimeoutMs,
    });
    const elapsed = Math.max(0, clock() - started);
    candidates.push({
      encoder,
      outcome: boundedOutcome(raw, elapsed, candidateTimeoutMs),
      durationMs: elapsed,
    });
  }
  const selected = selectQualifiedHardwareEncoder(baseline, candidates, { maxSpeedRatio: input.maxSpeedRatio });
  return { baseline, candidates, selected };
}

export interface HardwareProbeOptions {
  /** 单项探测的硬超时上限 (有界)。 */
  timeoutMs?: number;
  /** 单测可注入 spawn, 生产走系统 ffmpeg。 */
  spawnImpl?: typeof spawn;
  /** 单测可注入时钟 (与 spawnImpl 配套测耗时/超时)。 */
  clock?: HardwareProbeClock;
  /** 可覆盖硬件相对软件基线的速度阈值 (默认 0.8)。 */
  maxSpeedRatio?: number;
}

let probeCache: { ffmpeg: string; encoder: HardwareEncoder | null } | null = null;
let probeInFlight: { ffmpeg: string; promise: Promise<HardwareEncoder | null> } | null = null;
let probeGeneration = 0;
const activeProbeChildren = new Set<ChildProcess>();

/** 清空探测缓存 (测试、设置变化或关服释放探测进程)。 */
export function resetHardwareEncoderProbe(): void {
  probeGeneration += 1;
  for (const child of [...activeProbeChildren]) {
    try {
      child.kill("SIGKILL");
    } catch {
      // 已退出
    }
  }
  activeProbeChildren.clear();
  probeCache = null;
  probeInFlight = null;
}

/**
 * 运行期硬编失败: 本进程后续请求直接走软件, 不再逐段/逐请求反复探测和尝试硬编。
 * 重新开关设置或重启进程后才会再探测。
 */
export function markHardwareEncoderFailed(ffmpeg: string, _encoder?: HardwareEncoder | null): void {
  probeGeneration += 1;
  probeCache = { ffmpeg, encoder: null };
  probeInFlight = null;
}

export function cachedHardwareEncoder(ffmpeg: string): HardwareEncoder | null {
  if (!probeCache || probeCache.ffmpeg !== ffmpeg) return null;
  return probeCache.encoder;
}

export function isHardwareProbeSettled(ffmpeg: string): boolean {
  return probeCache !== null && probeCache.ffmpeg === ffmpeg;
}

/**
 * 非阻塞选择: 有已落地结果就返回 (可用时返回编码器, 失败返回 null);
 * 还没探测就后台启动探测并返回 null, 当前会话先用软件。
 */
export function selectHardwareEncoder(ffmpeg: string, options: HardwareProbeOptions = {}): HardwareEncoder | null {
  if (probeCache && probeCache.ffmpeg === ffmpeg) return probeCache.encoder;
  void startHardwareEncoderProbe(ffmpeg, options);
  return null;
}

/** 异步探测并缓存; 同一 ffmpeg 路径并发调用共享同一个 in-flight Promise。 */
export function startHardwareEncoderProbe(
  ffmpeg: string,
  options: HardwareProbeOptions = {},
): Promise<HardwareEncoder | null> {
  if (probeCache && probeCache.ffmpeg === ffmpeg) return Promise.resolve(probeCache.encoder);
  if (probeInFlight && probeInFlight.ffmpeg === ffmpeg) return probeInFlight.promise;
  const generation = probeGeneration;
  const timeoutMs = normalizeHardwareProbeTimeout(options.timeoutMs);
  const spawnImpl = options.spawnImpl ?? spawn;
  const clock = options.clock ?? Date.now;
  let promiseRef: Promise<HardwareEncoder | null> | null = null;
  const promise = (async () => {
    let found: HardwareEncoder | null = null;
    try {
      const processRunner = createProcessProbeRunner(ffmpeg, spawnImpl, clock);
      const plan = await runHardwareProbePlan({
        run: async (request) => {
          // 设置切换/运行期失败/关服后不再启动新的探测子进程。
          if (generation !== probeGeneration) return "failed";
          return processRunner(request);
        },
        clock,
        timeoutMs,
        maxSpeedRatio: options.maxSpeedRatio,
      });
      if (generation !== probeGeneration) return null;
      found = plan.selected;
      return found;
    } finally {
      if (probeInFlight && probeInFlight.promise === promiseRef) probeInFlight = null;
      if (generation === probeGeneration) probeCache = { ffmpeg, encoder: found };
    }
  })();
  promiseRef = promise;
  probeInFlight = { ffmpeg, promise };
  return promise;
}

/** 真实子进程探测执行器: 有界超时杀子进程、丢弃输出但校验实际产出 MPEG-TS 合法。 */
function createProcessProbeRunner(
  ffmpeg: string,
  spawnImpl: typeof spawn,
  clock: HardwareProbeClock,
): HardwareProbeRunner {
  return (request) =>
    new Promise<HardwareProbeOutcome>((resolve) => {
      const started = clock();
      let child: ChildProcess;
      try {
        child = spawnImpl(ffmpeg, request.args, {
          stdio: ["ignore", "pipe", "ignore"],
          windowsHide: true,
        });
      } catch {
        resolve("failed");
        return;
      }
      activeProbeChildren.add(child);
      let settled = false;
      let timedOut = false;
      let spawnError = false;
      let outputBytes = 0;
      let head: Buffer = Buffer.alloc(0);
      let timer: ReturnType<typeof setTimeout> | null = null;
      const settle = (outcome: HardwareProbeOutcome): void => {
        if (settled) return;
        settled = true;
        if (timer) clearTimeout(timer);
        activeProbeChildren.delete(child);
        try {
          child.stdout?.removeAllListeners("data");
          child.stderr?.removeAllListeners("data");
        } catch {
          // ignore
        }
        resolve(outcome);
      };
      try {
        child.stdout?.on("data", (chunk: Buffer | string) => {
          const buf = typeof chunk === "string" ? Buffer.from(chunk) : chunk;
          outputBytes += buf.length;
          if (head.length < 376) {
            const need = 376 - head.length;
            head = Buffer.concat([head, buf.subarray(0, Math.min(need, buf.length))]);
          }
        });
      } catch {
        // 假 spawn 可能没有 stdout
      }
      timer = setTimeout(() => {
        timedOut = true;
        try {
          child.kill("SIGKILL");
        } catch {
          // 已退出
        }
        settle("timeout");
      }, request.timeoutMs);
      (timer as { unref?: () => void }).unref?.();
      child.on("error", () => {
        spawnError = true;
        settle("failed");
      });
      child.on("close", (code, signal) => {
        const elapsedMs = clock() - started;
        settle(
          classifyHardwareProbeOutcome({
            spawnError,
            timedOut,
            exitCode: code,
            signal,
            outputBytes,
            outputHead: head,
            elapsedMs,
            timeoutMs: request.timeoutMs,
          }),
        );
      });
    });
}
