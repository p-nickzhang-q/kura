import { afterEach, describe, expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  applyPathMappings,
  loadSettings,
  normalizePathMappings,
  openRuntime,
  resolvePaths,
  resolveRealPath,
  saveSettings,
} from "../src/index";

let root: string | null = null;

afterEach(async () => {
  if (root) await rm(root, { recursive: true, force: true });
  root = null;
});

describe("路径映射 (ADR 0017 决策 5)", () => {
  test("最长前缀匹配 + 路径分隔符边界, 不改其余部分", () => {
    const mappings = [
      { from: "/volume1/video", to: "/media/video" },
      { from: "/volume1/video/anime", to: "/media/anime" },
    ];
    expect(applyPathMappings("/volume1/video/ABC-001/a.mp4", mappings, "linux")).toBe("/media/video/ABC-001/a.mp4");
    expect(applyPathMappings("/volume1/video/anime/X/a.mkv", mappings, "linux")).toBe("/media/anime/X/a.mkv");
    // 边界: /volume1/video2 不该命中 /volume1/video
    expect(applyPathMappings("/volume1/video2/a.mp4", mappings, "linux")).toBe("/volume1/video2/a.mp4");
    expect(applyPathMappings("/volume1/video", mappings, "linux")).toBe("/media/video");
    expect(applyPathMappings("/other/a.mp4", mappings, "linux")).toBe("/other/a.mp4");
  });

  test("normalizePathMappings 去空/去首尾空白; 配置 0600 落盘并读回", async () => {
    expect(normalizePathMappings([{ from: " /a ", to: " /b " }, { from: "", to: "/x" }, null, "bad"])).toEqual([
      { from: "/a", to: "/b" },
    ]);
    root = await mkdtemp(join(tmpdir(), "kura-pathmap-"));
    const dataDir = join(root, "data");
    const paths = resolvePaths({ ...process.env, KURA_DATA_DIR: dataDir });
    const saved = saveSettings(paths, {
      pathMappings: [
        { from: "/volume1/video", to: "/media/video" },
        { from: "", to: "/ignored" },
      ],
    });
    expect(saved.pathMappings).toEqual([{ from: "/volume1/video", to: "/media/video" }]);
    const loaded = loadSettings(paths);
    expect(loaded.pathMappings).toEqual([{ from: "/volume1/video", to: "/media/video" }]);

    const rt = await openRuntime({ dataDir });
    try {
      rt.settings = loaded;
      expect(resolveRealPath(rt, "/volume1/video/Show/01.mkv")).toBe("/media/video/Show/01.mkv");
      expect(resolveRealPath(rt, "/volume1/video2/01.mkv")).toBe("/volume1/video2/01.mkv");
    } finally {
      rt.close();
    }
  });
});
