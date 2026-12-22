/**
 * 连续 HLS 转码/重封装管线 (阶段 2, ADR 0018)。
 *
 * 为什么单独成模块: lan.ts 已经承载鉴权/路由/播放页/API, 而这里的分段规划、
 * MPEG-TS 切分、单会话背压与生命周期有自己的一套不变量, 混在一起既难测也容易
 * 把旧版「每段独立 spawn ffmpeg」重新带回段间音画不同步。本模块不读环境变量、
 * 不访问网络, 只做纯规划 + 子进程流处理, 路由与缓存由 lan.ts 接入。
 */
import { spawn, type ChildProcess } from "node:child_process";
import { hardwareVideoEncodeArgs, type HardwareEncoder } from "./hardware-encode";

export type HlsPipelineMode = "transcode" | "remux" | "audio-only";

/** lan.ts 的 MediaProbeInfo 结构子集; 避免模块反向 import lan.ts 造成循环依赖。 */
export interface HlsProbeLike {
  durationSec: number | null;
  videoCodec: string | null;
  pixFmt: string | null;
  width: number | null;
  height: number | null;
  audioCodec: string | null;
  profile: string | null;
  level: number | null;
  audioProfile: string | null;
  audioChannels?: number | null;
  frameRate?: number | null;
  videoDurationSec?: number | null;
  videoStartTime?: number | null;
  audioStartTime?: number | null;
}

/** 默认分段长度 (秒): 2s, 与 lan.ts 的 HLS_SEGMENT_SEC 保持一致 (本模块不反向 import lan.ts)。 */
export const HLS_CONTINUOUS_DEFAULT_SEGMENT_SEC = 2;
/**
 * 重封装/仅转音频允许的最大单段时长 (秒)。
 * 长 GOP (如 10s) 原样复制会让单段过长、安卓 seek/起播等待久; 超过该阈值就回退全转码,
 * 用 2s 强制关键帧换取可预测的跳转粒度 (不牺牲兼容性: 全转码仍输出 H.264 High 4.2 + AAC)。
 */
export const HLS_COPY_MAX_SEGMENT_SEC = 4;

export interface HlsSegmentSpec {
  index: number;
  startSec: number;
  endSec: number;
  durationSec: number;
}

export interface HlsSegmentPlan {
  mode: HlsPipelineMode;
  segments: HlsSegmentSpec[];
  targetDurationSec: number;
  /** 全转码时用于强制关键帧的帧量化段长; 重封装时等于 nominal segSec (默认 2s), 仅作参考。 */
  segmentDurationSec: number;
}

const MIN_TAIL_SEC = 0.05;
const EPS = 1e-6;

function finitePositive(value: number | null | undefined): number | null {
  return typeof value === "number" && Number.isFinite(value) && value > 0 ? value : null;
}

function normalizeH264Profile(raw: string | null | undefined): string | null {
  const text = (raw ?? "").trim().toLowerCase().replace(/\s+/g, " ");
  if (!text) return null;
  if (text.includes("high 4:4:4") || text.includes("high444")) return "high444";
  if (text.includes("high 4:2:2") || text.includes("high422")) return "high422";
  if (text.includes("high 10") || text.includes("high10")) return "high10";
  if (text.includes("constrained baseline")) return "baseline";
  if (text.includes("baseline")) return "baseline";
  if (text === "main" || text.includes("main")) return "main";
  if (text.includes("high")) return "high";
  return text;
}

/** 视频能否不重编码直接复制到目标 H.264 High 4.2 / 1080p 的 HLS 流里。 */
export function isHlsVideoCopyCompatible(probe: HlsProbeLike): boolean {
  if (probe.videoCodec !== "h264") return false;
  if (probe.pixFmt !== "yuv420p" && probe.pixFmt !== "yuvj420p") return false;
  const profile = normalizeH264Profile(probe.profile);
  if (profile !== "baseline" && profile !== "main" && profile !== "high") return false;
  const level = finitePositive(probe.level);
  if (level === null || level > 42) return false;
  const width = finitePositive(probe.width);
  const height = finitePositive(probe.height);
  if (width === null || height === null) return false;
  if (width > 1920 || height > 1080) return false;
  return true;
}

/** 音频能否原样复制 (无音轨或 AAC-LC 至多双声道); 否则走「仅转音频」。 */
export function isHlsAudioCopyCompatible(probe: HlsProbeLike): boolean {
  if (!probe.audioCodec) return true;
  if (probe.audioCodec !== "aac") return false;
  const profile = (probe.audioProfile ?? "").trim().toLowerCase();
  if (profile !== "lc") return false;
  const channels = probe.audioChannels;
  if (typeof channels === "number" && Number.isFinite(channels) && channels > 2) return false;
  return true;
}

/** 只有视频处于目标可解码包线内时, 才值得去扫关键帧考虑无损重封装/仅转音频。 */
export function isHlsCopyCandidate(probe: HlsProbeLike): boolean {
  if (!isHlsVideoCopyCompatible(probe)) return false;
  // 容器/流起点差异过大时复制会保留原始偏移, 时间轴不好对齐, 转码归一化更稳。
  const vStart = probe.videoStartTime;
  if (typeof vStart === "number" && Number.isFinite(vStart) && (vStart < -0.15 || vStart > 0.2)) return false;
  const aStart = probe.audioStartTime;
  if (typeof aStart === "number" && Number.isFinite(aStart) && typeof vStart === "number" && Number.isFinite(vStart)) {
    if (Math.abs(aStart - vStart) > 0.5) return false;
  }
  return true;
}

export interface SelectHlsPlanInput {
  probe: HlsProbeLike;
  keyframes?: readonly number[] | null;
  segSec?: number;
}

/**
 * 依据素材实际关键帧/帧率生成固定 VOD 分段计划 (默认 2s):
 * - 全转码: 用帧量化后的固定段长 (23.976fps → 48 帧 = 2.002s) 强制关键帧, 避免非整数帧率下
 *   `ceil(duration/2)` 造出 0.1s 假尾段; EXTINF 用真实段长。
 * - 重封装/仅转音频: 严格用源视频真实关键帧切段, 不强行套固定秒数; 首关键帧必须从 0 开始、
 *   关键帧单调且单段不超过 HLS_COPY_MAX_SEGMENT_SEC (4s), 否则退回全转码保证可播与跳转粒度。
 */
export function selectHlsPlan(input: SelectHlsPlanInput): HlsSegmentPlan {
  const probe = input.probe;
  const totalSec = finitePositive(probe.durationSec);
  const videoSec = finitePositive(probe.videoDurationSec) ?? totalSec;
  if (videoSec === null) {
    return {
      mode: "transcode",
      segments: [{ index: 0, startSec: 0, endSec: 1, durationSec: 1 }],
      targetDurationSec: 1,
      segmentDurationSec: HLS_CONTINUOUS_DEFAULT_SEGMENT_SEC,
    };
  }
  const totalEnd = Math.max(videoSec, totalSec ?? videoSec);
  const segSec = finitePositive(input.segSec) ?? HLS_CONTINUOUS_DEFAULT_SEGMENT_SEC;

  if (isHlsCopyCandidate(probe)) {
    const copyPlan = buildCopyPlan(probe, input.keyframes, videoSec, totalEnd, segSec);
    if (copyPlan) return copyPlan;
  }
  return buildTranscodePlan(probe, videoSec, totalEnd, segSec);
}

function buildCopyPlan(
  probe: HlsProbeLike,
  keyframes: readonly number[] | null | undefined,
  videoSec: number,
  totalEnd: number,
  segSec: number,
): HlsSegmentPlan | null {
  if (!keyframes || keyframes.length === 0) return null;
  const sorted = [...keyframes]
    .filter((v) => Number.isFinite(v) && v >= -0.001)
    .map((v) => Math.max(0, v))
    .sort((a, b) => a - b);
  const unique: number[] = [];
  for (const value of sorted) {
    if (unique.length === 0 || value - unique[unique.length - 1]! > 0.05) unique.push(value);
  }
  if (unique.length === 0) return null;
  if (unique[0]! > 0.05) return null; // 首关键帧不在开头: 复制无法从 0 开始
  unique[0] = 0;
  // 最后一个关键帧离片尾太近时并进前一段, 避免造出几十毫秒的假段。
  while (unique.length > 1 && unique[unique.length - 1]! >= videoSec - MIN_TAIL_SEC) {
    unique.pop();
  }
  const mode: HlsPipelineMode = isHlsAudioCopyCompatible(probe) ? "remux" : "audio-only";
  // 从真实关键帧里按接近 segSec 的下一个关键帧分组 (1s GOP 聚成 ~2s);
  // 长 GOP 不强行套 2s, 但单段超过上限时由调用处回退全转码。
  const boundaries: number[] = [0];
  let cursor = 0;
  while (cursor < unique.length - 1) {
    const start = unique[cursor]!;
    // 剩余不足一个多目标段时直接作为尾段, 避免再切出零碎结尾。
    if (videoSec - start <= segSec * 1.05) break;
    const target = start + segSec;
    let nextIdx = cursor + 1;
    let bestDiff = Math.abs(unique[nextIdx]! - target);
    for (let j = cursor + 1; j < unique.length; j += 1) {
      const candidate = unique[j]!;
      if (candidate >= videoSec - MIN_TAIL_SEC) break;
      const diff = Math.abs(candidate - target);
      if (diff < bestDiff - EPS) {
        bestDiff = diff;
        nextIdx = j;
      }
      if (candidate > target + segSec) break;
    }
    const next = unique[nextIdx]!;
    if (next >= videoSec - MIN_TAIL_SEC) break;
    boundaries.push(next);
    cursor = nextIdx;
  }
  const segments: HlsSegmentSpec[] = [];
  for (let i = 0; i < boundaries.length; i += 1) {
    const start = boundaries[i]!;
    if (start >= videoSec - EPS) break;
    const next = i + 1 < boundaries.length ? boundaries[i + 1]! : null;
    const end = next === null ? totalEnd : Math.min(next, totalEnd);
    if (end - start <= EPS) continue;
    if (end - start > HLS_COPY_MAX_SEGMENT_SEC) return null;
    segments.push({ index: segments.length, startSec: start, endSec: end, durationSec: end - start });
  }
  if (segments.length === 0) return null;
  const maxDur = Math.max(...segments.map((s) => s.durationSec));
  return {
    mode,
    segments,
    targetDurationSec: Math.max(1, Math.round(maxDur)),
    segmentDurationSec: segSec,
  };
}

function buildTranscodePlan(
  probe: HlsProbeLike,
  videoSec: number,
  totalEnd: number,
  segSec: number,
): HlsSegmentPlan {
  const fps = finitePositive(probe.frameRate);
  let segmentDurationSec = segSec;
  if (fps !== null && fps >= 1 && fps <= 240) {
    const frames = Math.max(1, Math.round(segSec * fps));
    segmentDurationSec = frames / fps;
  }
  const segments: HlsSegmentSpec[] = [];
  for (let k = 0; ; k += 1) {
    const start = k * segmentDurationSec;
    if (start >= videoSec - MIN_TAIL_SEC) break;
    const nextBoundary = (k + 1) * segmentDurationSec;
    const isLast = nextBoundary >= videoSec - MIN_TAIL_SEC;
    const end = isLast ? totalEnd : nextBoundary;
    if (end - start <= EPS) continue;
    segments.push({ index: segments.length, startSec: start, endSec: end, durationSec: end - start });
    if (isLast) break;
    if (segments.length > 20000) break; // 异常时长保护, 远高于正常片长
  }
  if (segments.length === 0) {
    segments.push({ index: 0, startSec: 0, endSec: Math.max(totalEnd, 0.1), durationSec: Math.max(totalEnd, 0.1) });
  }
  const maxDur = Math.max(...segments.map((s) => s.durationSec));
  return {
    mode: "transcode",
    segments,
    targetDurationSec: Math.max(1, Math.round(maxDur)),
    segmentDurationSec,
  };
}

/** 用分段计划生成 VOD playlist: EXTINF 使用实际段长, 尾段也如实反映。 */
export function buildHlsPlaylistFromPlan(token: string, plan: HlsSegmentPlan): string {
  const encoded = encodeURIComponent(token);
  const lines: string[] = [
    "#EXTM3U",
    "#EXT-X-VERSION:3",
    `#EXT-X-TARGETDURATION:${Math.max(1, plan.targetDurationSec)}`,
    "#EXT-X-MEDIA-SEQUENCE:0",
    "#EXT-X-PLAYLIST-TYPE:VOD",
  ];
  for (const seg of plan.segments) {
    const dur = Number.isFinite(seg.durationSec) && seg.durationSec > 0 ? seg.durationSec : 0.001;
    lines.push(`#EXTINF:${dur.toFixed(3)},`);
    lines.push(`seg/${seg.index}.ts?token=${encoded}`);
  }
  lines.push("#EXT-X-ENDLIST");
  return `${lines.join("\n")}\n`;
}

export interface HlsContinuousArgsInput {
  inputPath: string;
  startSec: number;
  mode: HlsPipelineMode;
  segmentDurationSec: number;
  frameRate?: number | null;
  width?: number | null;
  maxWidth?: number;
  baseOffsetSec?: number;
  /** 仅全转码模式有效; 重封装/仅转音频忽略硬件编码器。 */
  hardware?: HardwareEncoder | null;
}

/**
 * 构建单会话连续输出 MPEG-TS 的参数 (数组传参, 不经 shell)。
 * 所有段共享同一组编码器与同一时间轴: `-output_ts_offset = 基准 + 本次起始绝对秒`,
 * `-ss` 放在 `-i` 前让输出从该绝对起点重新归零再加偏移, 所以跳转重建后时间戳仍落在
 * 原始绝对时间轴上, 不会从 0 重开。
 * `+resend_headers` 让 ffmpeg 在每个关键帧前重发 PAT/PMT, 服务端据此按包边界切段,
 * 不落盘也不重新编码。
 */
export function buildHlsContinuousArgs(input: HlsContinuousArgsInput): string[] {
  const start = Number.isFinite(input.startSec) && input.startSec > 0 ? input.startSec : 0;
  const segDur =
    Number.isFinite(input.segmentDurationSec) && input.segmentDurationSec > 0
      ? input.segmentDurationSec
      : HLS_CONTINUOUS_DEFAULT_SEGMENT_SEC;
  const base = Number.isFinite(input.baseOffsetSec) && (input.baseOffsetSec ?? 0) > 0 ? input.baseOffsetSec! : 1.4;
  const args: string[] = ["-hide_banner", "-loglevel", "error", "-nostdin", "-ss", start.toFixed(6), "-i", input.inputPath];
  args.push("-map", "0:v:0", "-map", "0:a:0?");
  if (input.mode === "transcode") {
    const maxWidth = input.maxWidth ?? 1920;
    if (typeof input.width === "number" && input.width > maxWidth) args.push("-vf", `scale=${maxWidth}:-2`);
    const fps = input.frameRate;
    const keyint =
      typeof fps === "number" && Number.isFinite(fps) && fps >= 1 && fps <= 240
        ? Math.max(1, Math.round(segDur * fps))
        : 240;
    if (input.hardware) {
      args.push(...hardwareVideoEncodeArgs(input.hardware));
    } else {
      args.push("-c:v", "libx264", "-preset", "veryfast", "-crf", "23");
    }
    args.push(
      "-pix_fmt",
      "yuv420p",
      "-profile:v",
      "high",
      "-level:v",
      "4.2",
      "-g",
      String(keyint),
      "-keyint_min",
      String(keyint),
      "-sc_threshold",
      "0",
      "-force_key_frames",
      `expr:gte(t,n_forced*${segDur.toFixed(6)})`,
      "-c:a",
      "aac",
      "-b:a",
      "128k",
      "-ac",
      "2",
    );
  } else if (input.mode === "audio-only") {
    args.push("-c:v", "copy", "-c:a", "aac", "-b:a", "128k", "-ac", "2");
  } else {
    args.push("-c:v", "copy", "-c:a", "copy");
  }
  args.push(
    "-output_ts_offset",
    (base + start).toFixed(6),
    "-muxdelay",
    "0",
    "-muxpreload",
    "0",
    "-mpegts_flags",
    "+resend_headers",
    "-f",
    "mpegts",
    "pipe:1",
  );
  return args;
}

/* ---------------- MPEG-TS 连续流切段器 (纯内存, 无落盘) ---------------- */

const TS_PACKET_SIZE = 188;
const MAX_CANDIDATE_PACKETS = 256;

function tsPayload(packet: Buffer): Buffer {
  const afc = (packet[3]! >> 4) & 3;
  let offset = 4;
  if (afc === 2 || afc === 3) {
    const alen = packet[4] ?? 0;
    offset = 5 + alen;
  }
  if (afc !== 1 && afc !== 3) return Buffer.alloc(0);
  return offset < TS_PACKET_SIZE ? packet.subarray(offset) : Buffer.alloc(0);
}

function tsRandomAccess(packet: Buffer): boolean {
  const afc = (packet[3]! >> 4) & 3;
  if (afc !== 2 && afc !== 3) return false;
  const alen = packet[4] ?? 0;
  if (alen < 1) return false;
  return ((packet[5] ?? 0) & 0x40) !== 0;
}

function tsPesPts(packet: Buffer): number | null {
  const payload = tsPayload(packet);
  if (payload.length < 14) return null;
  if (payload[0] !== 0 || payload[1] !== 0 || payload[2] !== 1) return null;
  const flags = payload[7] ?? 0;
  if ((flags & 0x80) === 0) return null;
  const b0 = payload[9]!;
  const b1 = payload[10]!;
  const b2 = payload[11]!;
  const b3 = payload[12]!;
  const b4 = payload[13]!;
  const pts = ((b0 >> 1) & 7) * 2 ** 30 + b1 * 2 ** 22 + ((b2 >> 1) & 0x7f) * 2 ** 15 + b3 * 2 ** 7 + ((b4 >> 1) & 0x7f);
  return pts / 90000;
}

function parsePatPmtPid(packet: Buffer): number | null {
  const payload = tsPayload(packet);
  if (payload.length < 12) return null;
  const pointer = payload[0] ?? 0;
  const table = pointer + 1;
  if (table + 12 > payload.length) return null;
  if (payload[table] !== 0x00) return null;
  return ((payload[table + 10]! & 0x1f) << 8) | payload[table + 11]!;
}

function isKeyframeVideoPes(packet: Buffer, streamId: number): boolean {
  if (streamId !== 0xe0) return false;
  if (tsRandomAccess(packet)) return true;
  // 个别源不写 random_access_indicator 时, 在 PES 头部后的前 64 字节找 H.264 IDR NAL (type 5)。
  const payload = tsPayload(packet);
  if (payload.length < 16) return false;
  const headerLen = payload[8] ?? 0;
  const start = 9 + headerLen;
  const end = Math.min(payload.length, start + 64);
  for (let i = start; i + 3 < end; i += 1) {
    if (payload[i] === 0 && payload[i + 1] === 0 && payload[i + 2] === 1) {
      if ((payload[i + 3]! & 0x1f) === 5) return true;
      i += 2;
    }
  }
  return false;
}

export interface MpegTsSplitterOptions {
  /** 单段内存硬上限, 超过视为异常并停止本会话; 默认 64MB。 */
  maxSegmentBytes?: number;
  /**
   * 期望的段边界视频 PTS (秒, 输出绝对时间戳, 升序)。提供时只在视频关键帧 PTS 到达
   * 该边界时切段 (重封装会保留源里更密的关键帧, 不能每个都切成一段); 缺省则每个关键帧都切。
   */
  boundaryPts?: number[];
  onSegment: (body: Buffer) => void;
  onOverflow?: (bytes: number) => void;
}

/**
 * 把连续 MPEG-TS 字节流按视频关键帧切回独立 `.ts` 段。
 * 依赖 mpegts muxer 的 `+resend_headers` (PAT/PMT 紧邻关键帧前重发), 切点取那对 PAT 包,
 * 因此每段开头都是 PAT/PMT + 关键帧 PES, 且所有 TS 包仍按原顺序恰好出现一次 ——
 * 拼接后与 ffmpeg 原始连续流逐字节等价, 音视频 DTS 天然连续、无重叠无倒退。
 */
export class MpegTsSegmentSplitter {
  private remainder: Buffer = Buffer.alloc(0);
  private current: Buffer[] = [];
  private currentBytes = 0;
  private candidate: Buffer[] | null = null;
  private candidateBytes = 0;
  private videoPid: number | null = null;
  private pmtPid: number | null = null;
  private lastPatPmt: Buffer[] = [];
  private pendingPat: Buffer | null = null;
  private currentHasVideo = false;
  private overflowed = false;
  private readonly maxBytes: number;
  private readonly boundaryPts: number[] | null;

  constructor(private readonly options: MpegTsSplitterOptions) {
    this.maxBytes = options.maxSegmentBytes ?? 64 * 1024 * 1024;
    this.boundaryPts = options.boundaryPts && options.boundaryPts.length > 0 ? [...options.boundaryPts] : null;
  }

  push(chunk: Buffer): void {
    if (this.overflowed || chunk.byteLength === 0) return;
    const data = this.remainder.byteLength > 0 ? Buffer.concat([this.remainder, chunk]) : chunk;
    let offset = 0;
    while (offset + TS_PACKET_SIZE <= data.byteLength) {
      if (data[offset] !== 0x47) {
        // 不丢同步: 扫描下一个包边界
        let next = offset + 1;
        while (next + TS_PACKET_SIZE <= data.byteLength && data[next] !== 0x47) next += 1;
        offset = next;
        continue;
      }
      const packet = data.subarray(offset, offset + TS_PACKET_SIZE);
      offset += TS_PACKET_SIZE;
      if (!this.handlePacket(packet)) return;
    }
    this.remainder = offset < data.byteLength ? Buffer.from(data.subarray(offset)) : Buffer.alloc(0);
  }

  flush(): void {
    if (this.overflowed) return;
    if (this.candidate && this.candidate.length > 0) {
      this.appendToCurrent(this.candidate, this.candidateBytes);
      this.candidate = null;
      this.candidateBytes = 0;
    }
    if (this.current.length > 0) this.emitCurrent();
    this.remainder = Buffer.alloc(0);
  }

  private handlePacket(packet: Buffer): boolean {
    const pid = ((packet[1]! & 0x1f) << 8) | packet[2]!;
    const pusi = ((packet[1]! >> 6) & 1) === 1;
    const payload = pusi ? tsPayload(packet) : Buffer.alloc(0);
    const isPesStart = pusi && payload.length >= 4 && payload[0] === 0 && payload[1] === 0 && payload[2] === 1;
    const streamId = isPesStart ? payload[3]! : -1;
    if (isPesStart && streamId === 0xe0) this.videoPid = pid;

    const isPat = pid === 0 && pusi;
    if (isPat) {
      const parsedPmt = parsePatPmtPid(packet);
      if (parsedPmt !== null) this.pmtPid = parsedPmt;
      if (this.candidate && this.candidate.length > 0) {
        this.appendToCurrent(this.candidate, this.candidateBytes);
        this.candidate = null;
        this.candidateBytes = 0;
      }
      this.pendingPat = packet;
      // 已有关键帧内容时, 从这里开始暂存候选 PAT, 等后续视频 PES 判断是否为关键帧边界。
      if (this.currentHasVideo) {
        this.candidate = [packet];
        this.candidateBytes = packet.byteLength;
      } else {
        this.appendPacket(packet);
      }
      return true;
    }
    if (this.pmtPid !== null && pid === this.pmtPid && pusi) {
      if (this.pendingPat) {
        this.lastPatPmt = [this.pendingPat, packet];
        this.pendingPat = null;
      }
      if (this.candidate) {
        this.candidate.push(packet);
        this.candidateBytes += packet.byteLength;
        if (this.candidate.length > MAX_CANDIDATE_PACKETS) this.flushCandidate();
        return true;
      }
      this.appendPacket(packet);
      return !this.overflowed;
    }

    if (isPesStart && streamId === 0xe0) {
      const key = isKeyframeVideoPes(packet, streamId);
      const hadVideo = this.currentHasVideo;
      if (key) {
        const isBoundary = this.shouldSplitAtKeyframe(packet);
        if (isBoundary) {
          if (this.candidate && this.candidate.length > 0) {
            if (hadVideo) {
              this.emitCurrent();
              this.current = [...this.candidate, packet];
              this.currentBytes = this.candidateBytes + packet.byteLength;
            } else {
              this.appendToCurrent(this.candidate, this.candidateBytes);
              this.appendPacket(packet);
            }
            this.candidate = null;
            this.candidateBytes = 0;
          } else {
            // 没有候选 PAT (异常/旧源): 用最近一次 PAT/PMT 兜底, 切在关键帧 PES 前。
            if (hadVideo) {
              this.emitCurrent();
              for (const p of this.lastPatPmt) this.appendPacket(p);
            }
            this.appendPacket(packet);
          }
          this.currentHasVideo = true;
          this.checkOverflow();
          return !this.overflowed;
        }
      }
      // 不是规划边界的关键帧或非关键帧视频 PES: 候选 PAT 只是周期重发, 并入当前段。
      if (this.candidate) this.flushCandidate();
      this.appendPacket(packet);
      this.currentHasVideo = true;
      return !this.overflowed;
    }

    if (this.candidate) {
      this.candidate.push(packet);
      this.candidateBytes += packet.byteLength;
      if (this.candidate.length > MAX_CANDIDATE_PACKETS) this.flushCandidate();
      return true;
    }
    this.appendPacket(packet);
    return !this.overflowed;
  }

  private shouldSplitAtKeyframe(packet: Buffer): boolean {
    if (!this.boundaryPts) return true;
    const pts = tsPesPts(packet);
    if (pts === null) return true;
    const tolerance = 0.08;
    while (this.boundaryPts.length > 0 && pts > this.boundaryPts[0]! + tolerance) {
      // 跳过了某个预期边界 (异常帧率/丢帧): 推进到下一个不晚于当前关键帧的边界, 避免永远不切。
      this.boundaryPts.shift();
    }
    if (this.boundaryPts.length === 0) return false;
    if (pts >= this.boundaryPts[0]! - tolerance) {
      this.boundaryPts.shift();
      return true;
    }
    return false;
  }

  private flushCandidate(): void {
    if (!this.candidate) return;
    const packets = this.candidate;
    const bytes = this.candidateBytes;
    this.candidate = null;
    this.candidateBytes = 0;
    this.appendToCurrent(packets, bytes);
  }

  private appendToCurrent(packets: readonly Buffer[], bytes: number): void {
    for (const p of packets) {
      this.current.push(p);
    }
    this.currentBytes += bytes;
    this.checkOverflow();
  }

  private appendPacket(packet: Buffer): void {
    this.current.push(packet);
    this.currentBytes += packet.byteLength;
    this.checkOverflow();
  }

  private checkOverflow(): void {
    if (this.overflowed) return;
    if (this.currentBytes > this.maxBytes || this.candidateBytes > this.maxBytes) {
      this.overflowed = true;
      this.options.onOverflow?.(this.currentBytes + this.candidateBytes);
      this.current = [];
      this.candidate = null;
      this.currentBytes = 0;
      this.candidateBytes = 0;
    }
  }

  private emitCurrent(): void {
    if (this.current.length === 0) return;
    const body = Buffer.concat(this.current, this.currentBytes);
    this.current = [];
    this.currentBytes = 0;
    this.currentHasVideo = false;
    if (body.byteLength > 0) this.options.onSegment(body);
  }
}

/* ---------------- 单 ffmpeg 连续会话 ---------------- */

export interface HlsSegmentOutcome {
  ok: boolean;
  body?: Buffer;
  reason?: "cancelled" | "spawn" | "failed" | "empty" | "finished" | "timeout";
  stderrTail?: string;
}

interface Waiter {
  resolve: (outcome: HlsSegmentOutcome) => void;
  timer: ReturnType<typeof setTimeout> | null;
}

export interface HlsContinuousSessionOptions {
  ffmpeg: string;
  args: string[];
  startIndex: number;
  segmentCount: number;
  /** 允许继续预读到的绝对段序号 (超过则暂停读 stdout 施加背压)。 */
  initialAllowedThrough: number;
  /** 一段完整生成后回调 (用于写内存 LRU); 先于等待者 resolve。 */
  onSegment?: (index: number, body: Buffer) => void;
  /** 会话终止回调 (正常结束/取消/失败各一次)。 */
  onFinish?: (info: { emitted: number; lastIndex: number; cancelled: boolean; error: string | null }) => void;
  maxSegmentBytes?: number;
  boundaryPts?: number[];
  spawnImpl?: typeof spawn;
  /** 硬编失败且尚未产出任何完整段时, 用这组软件参数安全重建会话 (清掉半段缓冲)。 */
  fallbackArgs?: string[];
  /** 当前主尝试失败 (探测假阳性 / 运行期硬编失败) 时通知调用方全局禁用该硬编。 */
  onHardwareFailure?: () => void;
}

/**
 * 一个连续编码会话: 单 ffmpeg + stdout 解析 + 有界预读 + 等待者合并。
 * 不向磁盘写任何临时文件; 预读超过窗口时暂停 stdout (操作系统管道自然阻塞 ffmpeg),
 * 内存上限由单段上限与外部 LRU 共同约束。
 */
export class HlsContinuousSession {
  readonly startIndex: number;
  readonly segmentCount: number;
  readonly endIndex: number;
  lastRequestedIndex: number;
  lastAccessAt: number;
  finished = false;
  cancelled = false;
  error: string | null = null;
  emittedCount = 0;
  lastEmittedIndex: number;
  paused = false;
  waitingCount = 0;
  spawned: boolean;
  /** 是否已经因为主尝试失败切到 fallbackArgs (最多一次)。 */
  fallbackAttempted: boolean;
  private child: ChildProcess | null = null;
  private splitter: MpegTsSegmentSplitter;
  private allowedThrough: number;
  private waiters = new Map<number, Set<Waiter>>();
  private stderrTail = "";
  private finalized = false;
  private readonly opts: HlsContinuousSessionOptions;
  private readonly spawnImpl: typeof spawn;
  private readonly fallbackArgs: string[] | null;

  constructor(opts: HlsContinuousSessionOptions) {
    this.opts = opts;
    this.spawnImpl = opts.spawnImpl ?? spawn;
    this.startIndex = Math.max(0, Math.floor(opts.startIndex));
    this.segmentCount = Math.max(1, Math.floor(opts.segmentCount));
    this.endIndex = this.startIndex + this.segmentCount - 1;
    this.lastEmittedIndex = this.startIndex - 1;
    this.lastRequestedIndex = this.startIndex;
    this.lastAccessAt = Date.now();
    this.allowedThrough = Math.max(this.startIndex, Math.floor(opts.initialAllowedThrough));
    this.spawned = false;
    this.fallbackAttempted = false;
    this.fallbackArgs = opts.fallbackArgs && opts.fallbackArgs.length > 0 ? [...opts.fallbackArgs] : null;
    this.splitter = this.createSplitter();
    this.start();
  }

  private createSplitter(): MpegTsSegmentSplitter {
    return new MpegTsSegmentSplitter({
      maxSegmentBytes: this.opts.maxSegmentBytes,
      boundaryPts: this.opts.boundaryPts,
      onSegment: (body) => this.handleSegment(body),
      onOverflow: () => this.fail("segment exceeds memory limit"),
    });
  }

  private start(): void {
    this.spawnChild(this.opts.args, false);
  }

  private spawnChild(args: string[], isFallback: boolean): void {
    let child: ChildProcess;
    try {
      child = this.spawnImpl(this.opts.ffmpeg, args, {
        stdio: ["ignore", "pipe", "pipe"],
        windowsHide: true,
      });
    } catch (err) {
      this.handleChildFailure(`spawn: ${String((err as Error)?.message ?? err)}`, "spawn", isFallback);
      return;
    }
    this.spawned = true;
    this.child = child;
    child.stdout?.on("data", (chunk: Buffer) => {
      if (this.child !== child || this.finished || this.cancelled) return;
      this.splitter.push(chunk);
      this.syncBackpressure();
    });
    child.stderr?.on("data", (chunk: Buffer) => {
      if (this.child !== child) return;
      this.stderrTail = (this.stderrTail + chunk.toString("utf8")).slice(-800);
    });
    child.on("error", (err) => {
      if (this.child !== child) return;
      this.child = null;
      this.releaseChildResources(child);
      this.handleChildFailure(`spawn: ${String((err as Error)?.message ?? err)}`, "spawn", isFallback);
    });
    child.on("close", (code) => {
      if (this.child !== child) return;
      this.child = null;
      if (this.finished || this.cancelled) {
        this.releaseChildResources(child);
        return;
      }
      if (code === 0) {
        this.splitter.flush();
        this.releaseChildResources(child);
        if (this.finished || this.cancelled) return;
        this.complete(false, null);
      } else {
        this.releaseChildResources(child);
        this.handleChildFailure(
          this.stderrTail.trim() || `ffmpeg exited with code ${code ?? "unknown"}`,
          "failed",
          isFallback,
        );
      }
    });
  }

  private handleChildFailure(message: string, reason: "failed" | "spawn", isFallback: boolean): void {
    if (this.finished || this.cancelled) return;
    if (!isFallback) this.opts.onHardwareFailure?.();
    // 还没产出任何完整段: 半段缓冲直接丢弃, 用软件参数从同一位置重建会话 (不拼接损坏流)。
    if (!isFallback && this.fallbackArgs && this.emittedCount === 0 && !this.fallbackAttempted) {
      this.fallbackAttempted = true;
      this.splitter = this.createSplitter();
      this.stderrTail = "";
      this.paused = false;
      this.child = null;
      this.spawnChild(this.fallbackArgs, true);
      return;
    }
    this.fail(message, reason);
  }

  /** 追加/更新允许预读到的绝对段序号, 并按需恢复被背压暂停的 stdout。 */
  allowThrough(index: number): void {
    if (!Number.isFinite(index)) return;
    const clamped = Math.min(this.endIndex, Math.max(this.startIndex, Math.floor(index)));
    if (clamped > this.allowedThrough) this.allowedThrough = clamped;
    this.lastAccessAt = Date.now();
    this.syncBackpressure();
  }

  /** 为某个段序号登记等待者; 同段多个请求共享同一份完整结果。 */
  waitFor(index: number, timeoutMs: number | null = null): { promise: Promise<HlsSegmentOutcome>; cancel: () => void } {
    this.lastAccessAt = Date.now();
    this.lastRequestedIndex = Math.max(this.lastRequestedIndex, index);
    let set = this.waiters.get(index);
    if (!set) {
      set = new Set();
      this.waiters.set(index, set);
    }
    let waiter!: Waiter;
    const promise = new Promise<HlsSegmentOutcome>((resolve) => {
      waiter = { resolve, timer: null };
    });
    if (timeoutMs !== null && Number.isFinite(timeoutMs) && timeoutMs > 0) {
      waiter.timer = setTimeout(() => {
        this.removeWaiter(index, waiter);
        waiter.resolve({ ok: false, reason: "timeout" });
      }, timeoutMs);
      (waiter.timer as { unref?: () => void }).unref?.();
    }
    set.add(waiter);
    this.waitingCount += 1;
    if (this.finished) {
      this.removeWaiter(index, waiter);
      waiter.resolve({ ok: false, reason: "finished" });
    }
    const cancel = (): void => {
      const removed = this.removeWaiter(index, waiter);
      if (removed) waiter.resolve({ ok: false, reason: "cancelled" });
    };
    return { promise, cancel };
  }

  private removeWaiter(index: number, waiter: Waiter): boolean {
    const set = this.waiters.get(index);
    if (!set || !set.delete(waiter)) return false;
    if (waiter.timer) clearTimeout(waiter.timer);
    waiter.timer = null;
    this.waitingCount = Math.max(0, this.waitingCount - 1);
    if (set.size === 0) this.waiters.delete(index);
    return true;
  }

  private handleSegment(body: Buffer): void {
    const index = this.startIndex + this.emittedCount;
    this.emittedCount += 1;
    this.lastEmittedIndex = index;
    if (index <= this.endIndex) {
      // 完整段先写缓存再唤醒等待者; 即使一个 chunk 里多切出一段也只多占一个段内存, 不丢不重。
      this.opts.onSegment?.(index, body);
      const set = this.waiters.get(index);
      if (set) {
        for (const waiter of [...set]) {
          if (this.removeWaiter(index, waiter)) waiter.resolve({ ok: true, body });
        }
      }
    }
    this.syncBackpressure();
  }

  /** 背压: 已发布的最后一段达到允许预读窗口且后面还有段时暂停读 stdout。 */
  private syncBackpressure(): void {
    if (this.finished || this.cancelled) return;
    const stdout = this.child?.stdout;
    if (!stdout) return;
    const shouldPause =
      this.lastEmittedIndex >= this.allowedThrough && this.lastEmittedIndex < this.endIndex && !this.finished;
    if (shouldPause && !this.paused) {
      stdout.pause();
      this.paused = true;
    } else if (!shouldPause && this.paused) {
      stdout.resume();
      this.paused = false;
    }
  }

  private fail(message: string, reason: "failed" | "spawn" = "failed"): void {
    if (this.finished || this.cancelled) return;
    this.error = message;
    this.complete(false, reason);
  }

  private complete(cancelled: boolean, reason: "failed" | "spawn" | null): void {
    if (this.finalized) return;
    this.finalized = true;
    this.finished = true;
    this.cancelled = cancelled;
    this.paused = false;
    const child = this.child;
    this.child = null;
    this.killChild(child);
    this.releaseChildResources(child);
    this.rejectAll(cancelled ? "cancelled" : reason === "spawn" ? "spawn" : reason === "failed" ? "failed" : "finished");
    this.opts.onFinish?.({
      emitted: this.emittedCount,
      lastIndex: this.lastEmittedIndex,
      cancelled,
      error: this.error,
    });
  }

  /** 取消/关停: 立刻 SIGKILL (Windows 同为强制终止), 拒绝所有等待请求并释放资源。 */
  stop(): void {
    if (this.finalized) return;
    this.complete(true, null);
  }

  private rejectAll(reason: NonNullable<HlsSegmentOutcome["reason"]>): void {
    for (const [index, set] of [...this.waiters.entries()]) {
      for (const waiter of [...set]) {
        if (this.removeWaiter(index, waiter)) {
          waiter.resolve({ ok: false, reason, stderrTail: this.stderrTail });
        }
      }
    }
    this.waiters.clear();
  }

  private killChild(child: ChildProcess | null): void {
    if (!child) return;
    try {
      if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
    } catch {
      // 已退出
    }
  }

  private releaseChildResources(child: ChildProcess | null): void {
    if (!child) return;
    try {
      // 只摘掉数据监听并销毁管道; error/close 监听保留 (回调里按 finished/cancelled 幂等忽略),
      // 避免 kill 之后异步 error/close 事件没有监听者而变成未捕获异常。
      child.stdout?.pause();
      child.stdout?.removeAllListeners("data");
      child.stdout?.destroy();
      child.stderr?.removeAllListeners("data");
      child.stderr?.destroy();
    } catch {
      // ignore
    }
  }

  snapshot(): {
    startIndex: number;
    lastEmittedIndex: number;
    emitted: number;
    pinned: boolean;
    paused: boolean;
    waiting: number;
    finished: boolean;
    cancelled: boolean;
  } {
    return {
      startIndex: this.startIndex,
      lastEmittedIndex: this.lastEmittedIndex,
      emitted: this.emittedCount,
      pinned: this.paused,
      paused: this.paused,
      waiting: this.waitingCount,
      finished: this.finished,
      cancelled: this.cancelled,
    };
  }
}
