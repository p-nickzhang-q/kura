import { describe, expect, test } from "bun:test";
import {
  filterPaletteActions,
  paletteEmptyText,
  stepPaletteIndex,
  type PaletteActionLike,
} from "../apps/desktop/src/components/paletteSearch";

const ACTIONS: PaletteActionLike[] = [
  { id: "scan", title: "扫描", hint: "只扫「电影库」", disabled: false },
  { id: "scrape", title: "刮削待处理", hint: "当前 3 条", disabled: false },
  { id: "nfo", title: "同步 NFO", hint: "先列清单, 确认后才写", disabled: true },
];

/** Ctrl+K 面板的纯逻辑 (动作过滤 / 键盘索引 / 空结果文案)。 */
describe("命令面板: 动作过滤", () => {
  test("空查询返回全部 (顺序不变), 空白也算空查询", () => {
    expect(filterPaletteActions(ACTIONS, "").map((a) => a.id)).toEqual(["scan", "scrape", "nfo"]);
    expect(filterPaletteActions(ACTIONS, "   ").map((a) => a.id)).toEqual(["scan", "scrape", "nfo"]);
  });

  test("标题或提示命中都算, 大小写不敏感", () => {
    expect(filterPaletteActions(ACTIONS, "nfo").map((a) => a.id)).toEqual(["nfo"]);
    expect(filterPaletteActions(ACTIONS, "电影库").map((a) => a.id)).toEqual(["scan"]);
    expect(filterPaletteActions(ACTIONS, "清单").map((a) => a.id)).toEqual(["nfo"]);
    expect(filterPaletteActions(ACTIONS, "不存在")).toEqual([]);
  });

  test("不修改原数组", () => {
    const hits = filterPaletteActions(ACTIONS, "");
    hits.pop();
    expect(ACTIONS).toHaveLength(3);
  });
});

describe("命令面板: 键盘索引", () => {
  test("上下到头绕回", () => {
    expect(stepPaletteIndex(0, 1, 3)).toBe(1);
    expect(stepPaletteIndex(2, 1, 3)).toBe(0);
    expect(stepPaletteIndex(0, -1, 3)).toBe(2);
    expect(stepPaletteIndex(1, -1, 3)).toBe(0);
  });

  test("空列表停在 0, 不会算出负数或 NaN", () => {
    expect(stepPaletteIndex(0, 1, 0)).toBe(0);
    expect(stepPaletteIndex(5, -1, 0)).toBe(0);
  });
});

describe("命令面板: 空结果文案", () => {
  test("有查询词且条目与动作都没命中才提示", () => {
    expect(paletteEmptyText("xyz", 0, false)).toBe("没有匹配的条目或动作");
  });

  test("空查询 / 有结果 / 正在搜索 都不提示", () => {
    expect(paletteEmptyText("", 0, false)).toBeNull();
    expect(paletteEmptyText("   ", 0, false)).toBeNull();
    expect(paletteEmptyText("xyz", 2, false)).toBeNull();
    expect(paletteEmptyText("xyz", 0, true)).toBeNull();
  });
});
