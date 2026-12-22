/**
 * 可选硬件视频编码 (只用于全转码路径)。
 *
 * 为什么不能只看 `ffmpeg -encoders`: 列表里有 h264_nvenc / h264_qsv / h264_amf 不代表这台机器
 * 现在真的能初始化并编码 (没驱动 / 没设备 / 驱动版本不匹配时列表照样有)。所以可用性必须用一次
 * 有界超时的短合成帧真实编码验证, 结果异步缓存、并发去重, 不阻塞起播/详情。
 *
 * 探测失败或运行期硬编失败 -> 调用方立刻回退 libx264 并调用 markHardwareEncoderFailed,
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

/** 顺序即优先级: NVIDIA -> Intel -> AMD。 */
export const HARDWARE_ENCODERS: readonly HardwareEncoder[] = [
  { id: "nvenc", label: "NVIDIA NVENC", codec: "h264_nvenc" },
  { id: "qsv", label: "Intel QSV", codec: "h264_qsv" },
  { id: "amf", label: "AMD AMF", codec: "h264_amf" },
];

export const DEFAULT_HARDWARE_PROBE_TIMEOUT_MS = 2500;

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

/** 短合成帧探测参数: 真实走编码器初始化 + 编码几帧, 不是 `-encoders` 列表检查。 */
export function buildHardwareProbeArgs(encoder: HardwareEncoder): string[] {
  return [
    "-hide_banner",
    "-loglevel",
    "error",
    "-nostdin",
    "-f",
    "lavfi",
    "-i",
    "testsrc2=size=256x144:rate=24:duration=0.25",
    "-frames:v",
    "4",
    ...hardwareVideoEncodeArgs(encoder),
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
    "-f",
    "null",
    "-",
  ];
}

export interface HardwareProbeOptions {
  /** 每个编码器探测的硬超时 (有界)。 */
  timeoutMs?: number;
  /** 单测可注入 spawn, 生产走系统 ffmpeg。 */
  spawnImpl?: typeof spawn;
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
  const timeoutMs = clampProbeTimeout(options.timeoutMs);
  const spawnImpl = options.spawnImpl ?? spawn;
  let promiseRef: Promise<HardwareEncoder | null> | null = null;
  const promise = (async () => {
    let found: HardwareEncoder | null = null;
    try {
      for (const encoder of HARDWARE_ENCODERS) {
        if (generation !== probeGeneration) return null;
        if (await probeEncoder(ffmpeg, encoder, timeoutMs, spawnImpl)) {
          found = encoder;
          break;
        }
      }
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

function clampProbeTimeout(value: number | undefined): number {
  if (typeof value !== "number" || !Number.isFinite(value)) return DEFAULT_HARDWARE_PROBE_TIMEOUT_MS;
  return Math.min(10_000, Math.max(100, Math.floor(value)));
}

function probeEncoder(
  ffmpeg: string,
  encoder: HardwareEncoder,
  timeoutMs: number,
  spawnImpl: typeof spawn,
): Promise<boolean> {
  return new Promise((resolve) => {
    let child: ChildProcess;
    try {
      child = spawnImpl(ffmpeg, buildHardwareProbeArgs(encoder), {
        stdio: ["ignore", "ignore", "ignore"],
        windowsHide: true,
      });
    } catch {
      resolve(false);
      return;
    }
    activeProbeChildren.add(child);
    let settled = false;
    let timer: ReturnType<typeof setTimeout> | null = null;
    const settle = (ok: boolean): void => {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      activeProbeChildren.delete(child);
      resolve(ok);
    };
    timer = setTimeout(() => {
      try {
        child.kill("SIGKILL");
      } catch {
        // 已退出
      }
      settle(false);
    }, timeoutMs);
    (timer as { unref?: () => void }).unref?.();
    child.on("error", () => settle(false));
    child.on("close", (code) => settle(code === 0));
  });
}
