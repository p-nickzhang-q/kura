import { afterEach, describe, expect, test } from "bun:test";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  EXIT,
  applyPathMappings,
  clearSidecarCacheAsync,
  createLibrary,
  fsListApi,
  getItemApi,
  libraryListApi,
  listItemsApi,
  loadSettings,
  normalizePathMappings,
  openRuntime,
  probeOrganizeCapability,
  resolveItemImagePath,
  resolvePaths,
  resolveRealPath,
  resolveRegisteredVideoPath,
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

describe("Windows 风格逻辑路径在 Linux/容器上的换算", () => {
  // 用户 NAS 上的真实三组映射
  const nasMappings = [
    { from: "Z:\\#整理完成", to: "/vol00/WUH721816ALE6L4/#整理完成" },
    { from: "Z:\\新库", to: "/vol00/WUH721816ALE6L4/新库" },
    { from: "Y:\\#整理完成", to: "/vol00/ST4000DM004-2U9104/#整理完成" },
  ];

  test("真实 NAS 映射: 中文/日文目录 + 盘符 + 反斜杠", () => {
    expect(applyPathMappings("Z:\\#整理完成\\AIKA\\ZUKO-088\\ZUKO-088.mp4", nasMappings, "linux")).toBe(
      "/vol00/WUH721816ALE6L4/#整理完成/AIKA/ZUKO-088/ZUKO-088.mp4",
    );
    expect(applyPathMappings("Z:\\新库\\日本語\\タイトル.mkv", nasMappings, "linux")).toBe(
      "/vol00/WUH721816ALE6L4/新库/日本語/タイトル.mkv",
    );
    expect(applyPathMappings("Y:\\#整理完成\\作品\\a.mp4", nasMappings, "linux")).toBe(
      "/vol00/ST4000DM004-2U9104/#整理完成/作品/a.mp4",
    );
    // 正斜杠写法的 Windows 逻辑路径也认
    expect(applyPathMappings("Z:/#整理完成/AIKA/a.mp4", nasMappings, "linux")).toBe(
      "/vol00/WUH721816ALE6L4/#整理完成/AIKA/a.mp4",
    );
  });

  test("前缀边界 / 未命中 / 大小写 / 尾部斜杠", () => {
    expect(applyPathMappings("Z:\\#整理完成2\\a.mp4", nasMappings, "linux")).toBe("Z:\\#整理完成2\\a.mp4");
    expect(applyPathMappings("Z:\\新库2\\a.mp4", nasMappings, "linux")).toBe("Z:\\新库2\\a.mp4");
    expect(applyPathMappings("X:\\#整理完成\\a.mp4", nasMappings, "linux")).toBe("X:\\#整理完成\\a.mp4");
    // 未命中时原样返回 (不改成 resolve 后的乱码)
    expect(applyPathMappings("Z:\\其他\\a.mp4", nasMappings, "linux")).toBe("Z:\\其他\\a.mp4");

    // Windows 逻辑路径匹配 from 大小写不敏感, 输出保留剩余部分原大小写
    expect(applyPathMappings("z:\\#整理完成\\AIKA\\Zuko.MP4", nasMappings, "linux")).toBe(
      "/vol00/WUH721816ALE6L4/#整理完成/AIKA/Zuko.MP4",
    );

    // from/to 末尾斜杠/反斜杠
    const trailing = [{ from: "Z:\\#整理完成\\", to: "/vol00/vol/#整理完成/" }];
    expect(applyPathMappings("Z:\\#整理完成\\AIKA\\a.mp4", trailing, "linux")).toBe(
      "/vol00/vol/#整理完成/AIKA/a.mp4",
    );
    expect(applyPathMappings("Z:\\#整理完成", trailing, "linux")).toBe("/vol00/vol/#整理完成");
  });

  test("最长前缀优先 (两段都命中取更长)", () => {
    const mappings = [
      { from: "Z:\\#整理完成", to: "/mnt/root" },
      { from: "Z:\\#整理完成\\AIKA", to: "/mnt/aika" },
    ];
    expect(applyPathMappings("Z:\\#整理完成\\AIKA\\x.mp4", mappings, "linux")).toBe("/mnt/aika/x.mp4");
    expect(applyPathMappings("Z:\\#整理完成\\其他\\x.mp4", mappings, "linux")).toBe("/mnt/root/其他/x.mp4");
  });

  test("根路径 Z:\\ 与 Windows → Windows 目标", () => {
    const rootMap = [{ from: "Z:\\", to: "/mnt/z" }];
    expect(applyPathMappings("Z:\\a\\b.mp4", rootMap, "linux")).toBe("/mnt/z/a/b.mp4");

    const winToWin = [{ from: "Z:\\#整理完成", to: "D:\\新盘\\完成" }];
    expect(applyPathMappings("Z:\\#整理完成\\AIKA\\a.mp4", winToWin, "linux")).toBe(
      "D:\\新盘\\完成\\AIKA\\a.mp4",
    );
    expect(applyPathMappings("Z:\\#整理完成", winToWin, "linux")).toBe("D:\\新盘\\完成");
  });

  test("POSIX 逻辑路径大小写敏感、不受 Windows 映射影响", () => {
    const posix = [{ from: "/volume1/Video", to: "/media/video" }];
    expect(applyPathMappings("/volume1/video/a.mp4", posix, "linux")).toBe("/volume1/video/a.mp4");
    expect(applyPathMappings("/volume1/Video/a.mp4", posix, "linux")).toBe("/media/video/a.mp4");
    // from 写成 Z:/ 也是 Windows 风格
    expect(applyPathMappings("Z:\\#整理完成\\a.mp4", [{ from: "Z:/", to: "/mnt" }], "linux")).toBe(
      "/mnt/#整理完成/a.mp4",
    );
    expect(applyPathMappings("/volume1/video/a.mp4", nasMappings, "linux")).toBe("/volume1/video/a.mp4");
  });
});

describe("service 层: Windows 逻辑路径 + POSIX 映射读到真实文件", () => {
  let root: string | null = null;
  let rt: Awaited<ReturnType<typeof openRuntime>> | null = null;

  afterEach(async () => {
    clearSidecarCacheAsync();
    rt?.close();
    rt = null;
    if (root) await rm(root, { recursive: true, force: true });
    root = null;
  });

  test("库列表 / 能力探测 / 文件定位 / 封面侧边图 / 目录浏览", async () => {
    root = await mkdtemp(join(tmpdir(), "kura-nas-"));
    const realLibrary = join(root, "vol", "#整理完成");
    const videoDir = join(realLibrary, "AIKA", "ZUKO-088");
    await mkdir(videoDir, { recursive: true });
    const videoFile = join(videoDir, "ZUKO-088.mp4");
    await writeFile(videoFile, Buffer.alloc(64, 7));
    await writeFile(join(videoDir, "ZUKO-088-poster.jpg"), Buffer.from([0xff, 0xd8, 0xff, 0xd9]));

    rt = await openRuntime({ dataDir: join(root, "data") });
    rt.settings = {
      ...rt.settings,
      pathMappings: [{ from: "Z:\\#整理完成", to: realLibrary }],
    };
    const library = createLibrary(rt.db, { name: "NAS 库", root: "Z:\\#整理完成", domain: "av" });
    rt.db.run("insert into items (number, content_type, title) values (?, 'censored', ?)", ["ZUKO-088", "作品"]);
    const logicalVideo = "Z:\\#整理完成\\AIKA\\ZUKO-088\\ZUKO-088.mp4";
    rt.db.run(
      "insert into media_files (path, library_id, number, size, mtime_ms) values (?, ?, ?, ?, ?)",
      [logicalVideo, library.id, "ZUKO-088", 64, 1],
    );
    const fileId = rt.db.get<{ id: number }>("select rowid as id from media_files where number = 'ZUKO-088'")!.id;

    // 库根可达性: 映射后能 stat 到目录 → rootMissing:false
    const libraries = (await libraryListApi(rt)) as unknown as { id: number; rootMissing: boolean }[];
    expect(libraries.find((item) => item.id === library.id)?.rootMissing).toBe(false);

    // 整理能力探测: 映射后的卷可写 → organizeAvailable true
    expect(probeOrganizeCapability(rt)).toEqual({ organizeAvailable: true, organizeReason: null });

    // /video/:id 定位到映射后的真实文件
    expect(resolveRegisteredVideoPath(rt, fileId)).toBe(videoFile);

    // 库根之外的 Windows 逻辑路径仍被拦 (映射边界不能放宽)
    rt.db.run("insert into items (number, content_type) values (?, 'censored')", ["EVIL-001"]);
    rt.db.run(
      "insert into media_files (path, library_id, number, size, mtime_ms) values (?, ?, ?, ?, ?)",
      ["Z:\\#整理完成2\\EVIL-001.mp4", library.id, "EVIL-001", 10, 1],
    );
    const evilId = rt.db.get<{ id: number }>("select rowid as id from media_files where number = 'EVIL-001'")!.id;
    expect(resolveRegisteredVideoPath(rt, evilId)).toBeNull();

    // 封面: 缓存没有时 fallback 到视频旁边现成的侧边图 (映射后读取)
    const cover = await resolveItemImagePath(rt, "ZUKO-088", "cover");
    expect(cover?.path).toBe(join(videoDir, "ZUKO-088-poster.jpg"));
    expect(cover?.contentType).toBe("image/jpeg");

    // /api/items 列表带封面, 详情文件名为纯文件名
    const list = (await listItemsApi(rt, { filters: {}, limit: 10, offset: 0 })) as unknown as {
      items: { key: string; cover: string | null }[];
    };
    const listed = list.items.find((item) => item.key === "ZUKO-088");
    expect(listed?.cover).toBe("/image?key=ZUKO-088&kind=cover");
    const detail = (await getItemApi(rt, { key: "ZUKO-088" })) as unknown as {
      files: { name: string; url: string }[];
    };
    expect(detail.files[0]).toMatchObject({ name: "ZUKO-088.mp4", url: `/video/${fileId}` });

    // /api/fs/list: 用 Windows 逻辑库根浏览, 返回同样风格的逻辑路径
    const rootListing = (await fsListApi(rt, { roots: ["Z:\\#整理完成"] })) as unknown as {
      path: string;
      dirs: { name: string; path: string }[];
    };
    expect(rootListing.path).toBe("Z:\\#整理完成");
    expect(rootListing.dirs).toEqual([{ name: "AIKA", path: "Z:\\#整理完成\\AIKA", isDirectory: true, size: null }]);
    const childListing = (await fsListApi(rt, { roots: ["Z:\\#整理完成"], path: "Z:\\#整理完成\\AIKA" })) as unknown as {
      dirs: { name: string }[];
    };
    expect(childListing.dirs.map((entry) => entry.name)).toEqual(["ZUKO-088"]);

    // 越界逻辑路径仍然拒绝
    await expect(
      fsListApi(rt, { roots: ["Z:\\#整理完成"], path: "Z:\\#整理完成2" }),
    ).rejects.toMatchObject({ exitCode: EXIT.USAGE });
  });
});
