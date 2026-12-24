/**
 * 播放进度写入口的 service (ADR 0014 / 0017)。
 * 唯一写库动作仍是 recordPlayback; 这里只负责输入校验与 HTTP 响应体形状 {ok, progress}。
 */
import type { Runtime } from "../runtime";
import { recordPlayback, type PlaybackProgress } from "../playback";
import { parseFileId } from "./media";
import type { JsonValue } from "./types";

export interface LanPlaybackPayload {
  fileId: number;
  positionSec: number;
  durationSec: number;
  finished?: boolean;
}

/**
 * 解析 POST /playback 的 JSON 体。非法就返回 null (路由层统一回 400)。
 * fileId 只接受正整数 (数字或纯数字字符串); position/duration 必须是有限数字,
 * duration 必须 >0; finished 可省略, 给了必须是布尔。
 */
export function parseLanPlaybackPayload(value: unknown): LanPlaybackPayload | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  const record = value as Record<string, unknown>;
  const fileId = parseFileId(record.fileId);
  if (fileId === null) return null;
  if (typeof record.positionSec !== "number" || !Number.isFinite(record.positionSec)) return null;
  if (typeof record.durationSec !== "number" || !Number.isFinite(record.durationSec) || record.durationSec <= 0) {
    return null;
  }
  const payload: LanPlaybackPayload = {
    fileId,
    positionSec: record.positionSec,
    durationSec: record.durationSec,
  };
  if (record.finished !== undefined) {
    if (typeof record.finished !== "boolean") return null;
    payload.finished = record.finished;
  }
  return payload;
}



export interface PlaybackApiResult {
  ok: true;
  progress: PlaybackProgress;
}

/** 记录一条播放进度; 参数非法抛 AppError(USAGE=4), 文件不存在抛 NOT_FOUND=5。 */
export async function recordPlaybackApi(
  rt: Runtime,
  payload: LanPlaybackPayload,
): Promise<JsonValue> {
  const progress = recordPlayback(rt, payload);
  return { ok: true, progress } as unknown as JsonValue;
}

