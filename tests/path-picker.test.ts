import { describe, expect, test } from "bun:test";
import {
  isPathWithin,
  isSamePath,
  parentPath,
  pathBreadcrumbs,
} from "../apps/desktop/src/components/pathPicker";

/** 网页端目录选择弹窗的纯路径逻辑 (面包屑 / 上一级 / 根判定)。 */
describe("PathPicker 路径纯函数", () => {
  test("parentPath: 逐级回退, 到根停止", () => {
    expect(parentPath("/media/movies/foo")).toBe("/media/movies");
    expect(parentPath("/media/movies/")).toBe("/media");
    expect(parentPath("/media")).toBe("/");
    expect(parentPath("/")).toBeNull();
    expect(parentPath("")).toBeNull();
    expect(parentPath("C:\\media\\movies")).toBe("C:\\media");
    expect(parentPath("C:\\media")).toBe("C:\\");
    expect(parentPath("C:\\")).toBeNull();
  });

  test("pathBreadcrumbs: 从命中的允许根开始, 每一级都可点", () => {
    expect(pathBreadcrumbs("/media/movies/foo", ["/media"])).toEqual([
      { label: "/media", path: "/media" },
      { label: "movies", path: "/media/movies" },
      { label: "foo", path: "/media/movies/foo" },
    ]);
    expect(pathBreadcrumbs("/media", ["/media"])).toEqual([{ label: "/media", path: "/media" }]);
  });

  test("pathBreadcrumbs: 多个根选最长前缀匹配", () => {
    expect(pathBreadcrumbs("/mnt/media/av/ABC-001", ["/mnt/media", "/mnt/media/av"])).toEqual([
      { label: "/mnt/media/av", path: "/mnt/media/av" },
      { label: "ABC-001", path: "/mnt/media/av/ABC-001" },
    ]);
  });

  test("pathBreadcrumbs: 根外用文件系统根/盘符展开", () => {
    expect(pathBreadcrumbs("/other/a", ["/media"])).toEqual([
      { label: "/", path: "/" },
      { label: "other", path: "/other" },
      { label: "a", path: "/other/a" },
    ]);
    expect(pathBreadcrumbs("D:\\video\\tv", ["C:\\media"])).toEqual([
      { label: "D:\\", path: "D:\\" },
      { label: "video", path: "D:\\video" },
      { label: "tv", path: "D:\\video\\tv" },
    ]);
  });

  test("isPathWithin / isSamePath: 边界按目录分隔符判定", () => {
    expect(isPathWithin("/media", "/media/movies")).toBe(true);
    expect(isPathWithin("/media", "/media2/movies")).toBe(false);
    expect(isPathWithin("/media", "/media")).toBe(true);
    expect(isSamePath("/media/movies/", "/media/movies")).toBe(true);
    expect(isSamePath("C:\\Media\\A", "c:/media/a")).toBe(true);
  });
});
