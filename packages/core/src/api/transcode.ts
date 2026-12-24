/**
 * 按需转码 / 原文件重封装的参数规划 (纯函数, ADR 0013 / 0015)。
 * ffmpeg 进程生命周期与并发名额在 HTTP 适配层, 这里只回答"用什么参数"。
 */
import { hardwareVideoEncodeArgs, type HardwareEncoder } from "../hardware-encode";

export const MAX_CONCURRENT_TRANSCODES = 3;
/** 客户端侧建议的预读上限 (秒), 也用于服务端参数之外的可读文档。 */
export const TRANSCODE_MAX_BUFFER_SEC = 30;

export const LAN_TRANSCODE_HEADERS: Record<string, string> = {
  "Content-Type": "video/mp4",
  "Cache-Control": "no-store",
  "Accept-Ranges": "none",
};

/** 解析请求里的 `start=<seconds>`: 非负有限数, 钳制到 [0, duration-0.5]; 非法回退 0。 */
export function clampTranscodeStart(value: unknown, durationSec: number | null): number {
  const text = typeof value === "number" ? String(value) : typeof value === "string" ? value.trim() : "";
  if (!text) return 0;
  const n = Number(text);
  if (!Number.isFinite(n) || n <= 0) return 0;
  // 服务端认不得真实时长时只拦一个离谱上界, 避免传进 ffmpeg 的垃圾参数
  const maxStart = durationSec !== null && Number.isFinite(durationSec) && durationSec > 0
    ? Math.max(0, durationSec - 0.5)
    : 24 * 3600;
  return Number(Math.min(n, maxStart).toFixed(3));
}

export interface TranscodeArgsInput {
  inputPath: string;
  startSec: number;
  width?: number | null;
  maxWidth?: number;
  /** 可选硬件编码器; 仅全转码 fMP4 使用, 不支持时传 null/省略即 libx264。 */
  hardware?: HardwareEncoder | null;
}

/**
 * 构建 ffmpeg 转码参数 (数组传参, 不经 shell, 参数里可能出现任意文件名)。
 * `-ss` 放在 `-i` 前: 转码输出时间戳从 ~0 开始, MSE 可以直接 append。
 * 输出 fMP4 (frag_keyframe+empty_moov+default_base_moof) → 可流式 pipe。
 */
export function buildTranscodeArgs(input: TranscodeArgsInput): string[] {
  const start = Number.isFinite(input.startSec) && input.startSec > 0 ? input.startSec : 0;
  const args: string[] = ["-hide_banner", "-loglevel", "error", "-nostdin"];
  args.push("-ss", start.toFixed(3), "-i", input.inputPath);
  const maxWidth = input.maxWidth ?? 1920;
  // 4K 源降到 1080p 能明显减负; 用探测到的宽度, 没探测结果就不加滤镜
  if (typeof input.width === "number" && input.width > maxWidth) args.push("-vf", `scale=${maxWidth}:-2`);
  args.push("-map", "0:v:0?", "-map", "0:a:0?");
  if (input.hardware) {
    args.push(...hardwareVideoEncodeArgs(input.hardware));
  } else {
    args.push("-c:v", "libx264", "-preset", "veryfast", "-crf", "23");
  }
  args.push(
    "-pix_fmt", "yuv420p",
    "-profile:v", "high",
    "-level:v", "4.2",
    "-g", "48",
    "-keyint_min", "48",
    "-sc_threshold", "0",
    "-c:a", "aac",
    "-b:a", "128k",
    "-ac", "2",
    "-movflags", "frag_keyframe+empty_moov+default_base_moof",
    "-f", "mp4",
    "pipe:1",
  );
  return args;
}

export type LanStreamMode = "transcode" | "copy" | "invalid";

/** 解析 `/transcode/:id?mode=` 的查询参数: 空/transcode 走转码, copy 走原文件重封装, 其它非法。 */
export function parseLanStreamMode(value: unknown): LanStreamMode {
  const raw = typeof value === "string" ? value.trim().toLowerCase() : "";
  if (!raw || raw === "transcode") return "transcode";
  if (raw === "copy") return "copy";
  return "invalid";
}

export interface CopyStreamArgsInput {
  inputPath: string;
  startSec: number;
}

/**
 * 构建直连 MP4 的「只重封装不重编码」ffmpeg 参数 (数组传参, 不经 shell)。
 * 起点必须是关键帧 (调用方用 pickKeyframe 选出): `-ss` 在 `-i` 前 + `-c:v copy -c:a copy`,
 * 输出 fMP4 且时间戳从 ~0 开始, 0 秒内容对应原文件第 startSec 秒 (响应头 X-Kura-Stream-Offset)。
 * 不写任何 `-c:v libx264`/滤镜: 画质与源完全一致, CPU 只花在 demux/mux 上。
 */
export function buildCopyArgs(input: CopyStreamArgsInput): string[] {
  const start = Number.isFinite(input.startSec) && input.startSec > 0 ? input.startSec : 0;
  return [
    "-hide_banner",
    "-loglevel",
    "error",
    "-nostdin",
    "-ss",
    start.toFixed(3),
    "-i",
    input.inputPath,
    "-map",
    "0:v:0",
    "-map",
    "0:a:0?",
    "-c:v",
    "copy",
    "-c:a",
    "copy",
    "-movflags",
    "frag_keyframe+empty_moov+default_base_moof",
    "-f",
    "mp4",
    "pipe:1",
  ];
}

