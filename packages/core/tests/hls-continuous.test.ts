import { describe, expect, test } from "bun:test";
import {
  HLS_CONTINUOUS_DEFAULT_SEGMENT_SEC,
  HLS_COPY_MAX_SEGMENT_SEC,
  MpegTsSegmentSplitter,
  buildHlsContinuousArgs,
  buildHlsPlaylistFromPlan,
  isHlsAudioCopyCompatible,
  isHlsCopyCandidate,
  isHlsVideoCopyCompatible,
  selectHlsPlan,
  type HlsProbeLike,
} from "../src/hls-continuous";
import { HLS_SEGMENT_SEC, HLS_TS_BASE_OFFSET_SEC } from "../src/lan";
import { HARDWARE_ENCODERS } from "../src/hardware-encode";

// 说明: 真实 LAN 路由集成测试放在 lan.test.ts 里 (与既有 HLS 全局会话池单测同一文件顺序执行,
// 避免 bun test 并发文件共享模块单例状态导致互相 reset)。

function baseProbe(overrides: Partial<HlsProbeLike> = {}): HlsProbeLike {
  return {
    durationSec: 20.02,
    videoCodec: "h264",
    pixFmt: "yuv420p",
    width: 1280,
    height: 720,
    audioCodec: "aac",
    profile: "High",
    level: 40,
    audioProfile: "LC",
    frameRate: 24000 / 1001,
    videoDurationSec: 20.02,
    videoStartTime: 0,
    audioStartTime: 0,
    ...overrides,
  };
}

describe("连续 HLS 规划 (hls-continuous 纯函数)", () => {
  test("默认分段常量与 lan 的 HLS_SEGMENT_SEC 一致 (2s); 重封装单段上限 4s", () => {
    expect(HLS_CONTINUOUS_DEFAULT_SEGMENT_SEC).toBe(2);
    expect(HLS_CONTINUOUS_DEFAULT_SEGMENT_SEC).toBe(HLS_SEGMENT_SEC);
    expect(HLS_COPY_MAX_SEGMENT_SEC).toBe(4);
  });

  test("全转码: 默认 2s 分段, 24000/1001 帧量化成 48 帧 = 2.002s, 尾段真实且不造 0.1s 假段", () => {
    const plan = selectHlsPlan({ probe: baseProbe({ videoCodec: "hevc", pixFmt: "yuv420p10le" }) });
    expect(plan.mode).toBe("transcode");
    expect(plan.segments.length).toBe(10);
    for (const seg of plan.segments) expect(seg.durationSec).toBeCloseTo(2.002, 3);
    expect(plan.segments.at(-1)!.endSec).toBeCloseTo(20.02, 3);
    expect(plan.targetDurationSec).toBe(2);
    expect(plan.segmentDurationSec).toBeCloseTo(2.002, 6);

    // 24fps 整帧率保持 2.000s; 23.976 非整数帧率不再用 ceil(duration/2) 切出假尾段
    const fps24 = selectHlsPlan({ probe: baseProbe({ frameRate: 24, videoDurationSec: 20, durationSec: 20 }) });
    expect(fps24.segments.map((s) => s.durationSec)).toEqual(new Array(10).fill(2));
    expect(fps24.targetDurationSec).toBe(2);

    // 未知帧率退回固定 2s, 尾段按总时长 (10s 整除; 10.5s 尾段 0.5s 真实)
    const unknown = selectHlsPlan({
      probe: baseProbe({ frameRate: null, videoDurationSec: 10, durationSec: 10 }),
    });
    expect(unknown.segments.map((s) => Number(s.durationSec.toFixed(3)))).toEqual([2, 2, 2, 2, 2]);
    const unknownTail = selectHlsPlan({
      probe: baseProbe({ frameRate: null, videoDurationSec: 10.5, durationSec: 10.5 }),
    });
    expect(unknownTail.segments.map((s) => Number(s.durationSec.toFixed(3)))).toEqual([2, 2, 2, 2, 2, 0.5]);
  });

  test("重封装/仅转音频资格: 目标包线、关键帧与实际时间轴条件", () => {
    expect(isHlsVideoCopyCompatible(baseProbe())).toBe(true);
    expect(isHlsVideoCopyCompatible(baseProbe({ profile: "Constrained Baseline", level: 31 }))).toBe(true);
    expect(isHlsVideoCopyCompatible(baseProbe({ videoCodec: "hevc" }))).toBe(false);
    expect(isHlsVideoCopyCompatible(baseProbe({ pixFmt: "yuv444p" }))).toBe(false);
    expect(isHlsVideoCopyCompatible(baseProbe({ profile: "High 4:4:4 Predictive" }))).toBe(false);
    expect(isHlsVideoCopyCompatible(baseProbe({ level: 51 }))).toBe(false);
    expect(isHlsVideoCopyCompatible(baseProbe({ width: 3840, height: 2160 }))).toBe(false);
    expect(isHlsAudioCopyCompatible(baseProbe())).toBe(true);
    expect(isHlsAudioCopyCompatible(baseProbe({ audioCodec: null }))).toBe(true);
    expect(isHlsAudioCopyCompatible(baseProbe({ audioCodec: "ac3" }))).toBe(false);
    expect(isHlsAudioCopyCompatible(baseProbe({ audioProfile: "HE-AAC" }))).toBe(false);
    expect(isHlsAudioCopyCompatible(baseProbe({ audioChannels: 6 }))).toBe(false);
    // 音频/视频起点差超过 0.5s 不复制, 交给全转码归一化
    expect(isHlsCopyCandidate(baseProbe({ audioStartTime: 1.2 }))).toBe(false);
  });

  test("重封装按真实关键帧分组 (1s GOP 聚成 ~2s), 长 GOP 超过 4s 上限回退全转码, 尾段真实", () => {
    const oneSec = [0, 1, 2, 3, 4, 5];
    const remux = selectHlsPlan({
      probe: baseProbe({ durationSec: 5, videoDurationSec: 5, frameRate: 10 }),
      keyframes: oneSec,
    });
    expect(remux.mode).toBe("remux");
    expect(remux.segments.map((s) => Number(s.durationSec.toFixed(3)))).toEqual([2, 2, 1]);

    // 4s GOP 仍在 4s 单段上限内: 保留真实关键帧 4s 段
    const fourSecGop = selectHlsPlan({
      probe: baseProbe({ durationSec: 8, videoDurationSec: 8, frameRate: 24 }),
      keyframes: [0, 4],
    });
    expect(fourSecGop.mode).toBe("remux");
    expect(fourSecGop.segments.map((s) => Number(s.durationSec.toFixed(3)))).toEqual([4, 4]);

    // 长 GOP: 只有 0/10 两个关键帧 → 单段 10s 超过 4s 上限, 回退 2s 全转码 (时间轴仍按真实帧率量化)
    const longGop = selectHlsPlan({
      probe: baseProbe({ durationSec: 17, videoDurationSec: 17, frameRate: 24 }),
      keyframes: [0, 10],
    });
    expect(longGop.mode).toBe("transcode");
    expect(longGop.segments.map((s) => Number(s.durationSec.toFixed(3)))).toEqual([2, 2, 2, 2, 2, 2, 2, 2, 1]);
    expect(longGop.targetDurationSec).toBe(2);
    expect(longGop.segments.map((s) => s.startSec)).toEqual([0, 2, 4, 6, 8, 10, 12, 14, 16]);

    // 音频不兼容 (AC3) → 仅转音频 (视频仍复制)
    const audioOnly = selectHlsPlan({
      probe: baseProbe({ durationSec: 8, videoDurationSec: 8, frameRate: 24, audioCodec: "ac3" }),
      keyframes: [0, 4],
    });
    expect(audioOnly.mode).toBe("audio-only");
    expect(audioOnly.segments.map((s) => Number(s.durationSec.toFixed(3)))).toEqual([4, 4]);

    // 无音频也可重封装
    const noAudio = selectHlsPlan({
      probe: baseProbe({ durationSec: 8, videoDurationSec: 8, frameRate: 24, audioCodec: null }),
      keyframes: [0, 4],
    });
    expect(noAudio.mode).toBe("remux");

    // 首关键帧不在开头 / 缺关键帧 / 单段超 30s → 保留全转码
    expect(
      selectHlsPlan({
        probe: baseProbe({ durationSec: 10, videoDurationSec: 10 }),
        keyframes: [1, 5],
      }).mode,
    ).toBe("transcode");
    expect(selectHlsPlan({ probe: baseProbe(), keyframes: null }).mode).toBe("transcode");
    expect(
      selectHlsPlan({
        probe: baseProbe({ durationSec: 40, videoDurationSec: 40 }),
        keyframes: [0, 35],
      }).mode,
    ).toBe("transcode");
  });

  test("buildHlsPlaylistFromPlan: EXTINF 用实际段长, 尾段如实, token 编码", () => {
    const plan = selectHlsPlan({
      probe: baseProbe({ durationSec: 10, videoDurationSec: 10, frameRate: 24 }),
    });
    const playlist = buildHlsPlaylistFromPlan("a+b/c", plan);
    const lines = playlist.split("\n");
    expect(lines).toContain("#EXT-X-TARGETDURATION:2");
    expect(lines).toContain("#EXT-X-PLAYLIST-TYPE:VOD");
    expect(lines.filter((l) => l.startsWith("#EXTINF:"))).toEqual([
      "#EXTINF:2.000,",
      "#EXTINF:2.000,",
      "#EXTINF:2.000,",
      "#EXTINF:2.000,",
      "#EXTINF:2.000,",
    ]);
    expect(lines.filter((l) => l.startsWith("seg/"))).toEqual([
      `seg/0.ts?token=${encodeURIComponent("a+b/c")}`,
      `seg/1.ts?token=${encodeURIComponent("a+b/c")}`,
      `seg/2.ts?token=${encodeURIComponent("a+b/c")}`,
      `seg/3.ts?token=${encodeURIComponent("a+b/c")}`,
      `seg/4.ts?token=${encodeURIComponent("a+b/c")}`,
    ]);
    expect(playlist.endsWith("#EXT-X-ENDLIST\n")).toBe(true);
  });

  test("buildHlsContinuousArgs: 单会话连续输出 + 绝对时间轴 + 重发 PAT/PMT", () => {
    const trans = buildHlsContinuousArgs({
      inputPath: "/movies/A B/x.mp4",
      startSec: 4.004,
      mode: "transcode",
      segmentDurationSec: 2.002,
      frameRate: 24000 / 1001,
      width: 3840,
      baseOffsetSec: HLS_TS_BASE_OFFSET_SEC,
    });
    const joined = trans.join(" ");
    expect(trans).toContain("/movies/A B/x.mp4");
    expect(trans.indexOf("-ss")).toBeLessThan(trans.indexOf("-i"));
    expect(trans[trans.indexOf("-ss") + 1]).toBe("4.004000");
    expect(joined).toContain("-vf scale=1920:-2");
    expect(joined).toContain("-g 48 -keyint_min 48 -sc_threshold 0");
    expect(joined).toContain("-force_key_frames expr:gte(t,n_forced*2.002000)");
    expect(joined).toContain("-c:a aac -b:a 128k -ac 2");
    expect(joined).toContain("-output_ts_offset 5.404000");
    expect(joined).toContain("-mpegts_flags +resend_headers");
    expect(trans.slice(-3)).toEqual(["-f", "mpegts", "pipe:1"]);
    expect(joined).not.toContain("-movflags");
    expect(joined).not.toContain("-output_ts_offset 1.4");

    const remux = buildHlsContinuousArgs({
      inputPath: "a.mp4",
      startSec: 0,
      mode: "remux",
      segmentDurationSec: HLS_SEGMENT_SEC,
    });
    const remuxJoined = remux.join(" ");
    expect(remuxJoined).toContain("-c:v copy -c:a copy");
    expect(remuxJoined).not.toContain("libx264");
    expect(remuxJoined).not.toContain("force_key_frames");

    const audioOnly = buildHlsContinuousArgs({
      inputPath: "a.mkv",
      startSec: 12,
      mode: "audio-only",
      segmentDurationSec: HLS_SEGMENT_SEC,
    });
    const audioJoined = audioOnly.join(" ");
    expect(audioJoined).toContain("-c:v copy -c:a aac -b:a 128k -ac 2");
    expect(audioJoined).toContain("-output_ts_offset 13.400000");
  });

  test("全转码可切换硬编但保留 H.264/AAC/像素格式/关键帧/绝对时间轴; 重封装/仅转音频不受影响", () => {
    for (const encoder of HARDWARE_ENCODERS) {
      const args = buildHlsContinuousArgs({
        inputPath: "a.mkv",
        startSec: 4.004,
        mode: "transcode",
        segmentDurationSec: 2.002,
        frameRate: 24000 / 1001,
        width: 320,
        baseOffsetSec: HLS_TS_BASE_OFFSET_SEC,
        hardware: encoder,
      });
      const joined = args.join(" ");
      expect(joined).toContain(`-c:v ${encoder.codec}`);
      expect(joined).not.toContain("libx264");
      expect(joined).toContain("-pix_fmt yuv420p -profile:v high -level:v 4.2");
      expect(joined).toContain("-g 48 -keyint_min 48 -sc_threshold 0");
      expect(joined).toContain("-force_key_frames expr:gte(t,n_forced*2.002000)");
      expect(joined).toContain("-c:a aac -b:a 128k -ac 2");
      expect(joined).toContain("-output_ts_offset 5.404000");
      expect(joined).toContain("-mpegts_flags +resend_headers");
    }
    const remux = buildHlsContinuousArgs({
      inputPath: "a.mp4",
      startSec: 0,
      mode: "remux",
      segmentDurationSec: 4,
      hardware: HARDWARE_ENCODERS[0],
    });
    expect(remux.join(" ")).toContain("-c:v copy -c:a copy");
    expect(remux.join(" ")).not.toContain("h264_nvenc");
    const audioOnly = buildHlsContinuousArgs({
      inputPath: "a.mkv",
      startSec: 0,
      mode: "audio-only",
      segmentDurationSec: 4,
      hardware: HARDWARE_ENCODERS[0],
    });
    expect(audioOnly.join(" ")).toContain("-c:v copy -c:a aac");
    expect(audioOnly.join(" ")).not.toContain("h264_nvenc");
  });

  test("MpegTsSegmentSplitter: 按 boundaryPts 过滤源里多余关键帧, 任意 chunk 边界对齐 188 字节", () => {
    // 构造最小可用 TS 包: PAT / PMT / 视频关键帧 PES (带 PTS + RAI) / 音频 PES。
    const packet = (pid: number, pusi: boolean, payload: Buffer, rai = false): Buffer => {
      const buf = Buffer.alloc(188, 0xff);
      buf[0] = 0x47;
      buf[1] = (pusi ? 0x40 : 0) | ((pid >> 8) & 0x1f);
      buf[2] = pid & 0xff;
      const afc = rai ? 3 : 1;
      buf[3] = (afc << 4) | 0;
      let off = 4;
      if (rai) {
        buf[4] = 1;
        buf[5] = 0x40;
        off = 6;
      }
      payload.copy(buf, off, 0, Math.min(payload.length, 188 - off));
      return buf;
    };
    const pat = packet(
      0,
      true,
      Buffer.from([0x00, 0x00, 0xb0, 0x0d, 0x00, 0x01, 0xc1, 0x00, 0x00, 0x00, 0x01, 0xf0, 0x00]),
    );
    const pmt = packet(
      4096,
      true,
      Buffer.from([0x00, 0x02, 0xb0, 0x0d, 0x00, 0x01, 0xc1, 0x00, 0x00, 0xe1, 0x00]),
    );
    const videoPes = (ptsSec: number): Buffer => {
      const pts = Math.round((ptsSec + HLS_TS_BASE_OFFSET_SEC) * 90000);
      const p = Buffer.alloc(16, 0);
      p[0] = 0; p[1] = 0; p[2] = 1; p[3] = 0xe0;
      p[6] = 0x80; p[7] = 0x80; p[8] = 0x05;
      p[9] = 0x21 | (((pts / 2 ** 30) & 7) << 1);
      p[10] = (pts / 2 ** 22) & 0xff;
      p[11] = (((pts / 2 ** 15) & 0x7f) << 1) | 1;
      p[12] = (pts / 2 ** 7) & 0xff;
      p[13] = (((pts) & 0x7f) << 1) | 1;
      return packet(256, true, p, true);
    };
    const audio = packet(257, true, Buffer.from([0, 0, 1, 0xc0, 0, 0, 0x80, 0x80, 5, 0x21, 0, 0, 0, 0, 0]));
    const chunks: Buffer[] = [];
    const splitter = new MpegTsSegmentSplitter({
      boundaryPts: [HLS_TS_BASE_OFFSET_SEC + 2.002, HLS_TS_BASE_OFFSET_SEC + 4.004],
      onSegment: (body) => chunks.push(body),
    });
    // 段 0: PAT/PMT + 关键帧 1.4 + 内部关键帧 3.0 (不在 boundaryPts 上, 不切) + 关键帧 3.402 (边界 1)
    const stream = Buffer.concat([
      pat, pmt, videoPes(0), audio,
      pat, pmt, videoPes(1.6), audio,
      pat, pmt, videoPes(2.002), audio,
      pat, pmt, videoPes(4.004), audio,
    ]);
    // 故意按 7 字节切 chunk 喂入, 验证跨 chunk 的 188 字节包对齐
    for (let i = 0; i < stream.length; i += 7) splitter.push(stream.subarray(i, Math.min(stream.length, i + 7)));
    splitter.flush();
    expect(chunks.length).toBe(3);
    // 拼接后包顺序/数量不丢不重 (30 个包)
    expect(chunks.reduce((sum, c) => sum + c.length, 0)).toBe(stream.length);
  });
});

