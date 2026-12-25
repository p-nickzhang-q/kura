import { describe, expect, test } from "bun:test";
import { matchDimensionId } from "../apps/desktop/src/components/libraryDimension";

/** 和 core 里 DIMENSIONS 一致的预设维度 (桌面端不得直接 import core)。 */
const DIMENSIONS = [
  { id: "number", label: "按番号", template: "{number}" },
  { id: "actor", label: "按演员", template: "{actor}/{number}" },
  { id: "actors", label: "按演员(全部)", template: "{actors}/{number}" },
  { id: "studio", label: "按片商", template: "{studio}/{number}" },
  { id: "label", label: "按厂牌", template: "{label}/{number}" },
  { id: "series", label: "按系列", template: "{series}/{number}" },
  { id: "content_type", label: "按类型", template: "{content_type}/{number}" },
  { id: "year", label: "按年份", template: "{year}/{number}" },
];

describe("整理维度反查: 模板 → 下拉选项", () => {
  test("字面相同直接命中", () => {
    expect(matchDimensionId("{actor}/{number}", DIMENSIONS)).toBe("actor");
    expect(matchDimensionId("{content_type}/{number}", DIMENSIONS)).toBe("content_type");
    expect(matchDimensionId("{number}", DIMENSIONS)).toBe("number");
  });

  test("默认番号库 {content_type}/{studio}/{number} 按首个占位符命中「按类型」", () => {
    expect(matchDimensionId("{content_type}/{studio}/{number}", DIMENSIONS)).toBe("content_type");
    expect(matchDimensionId("{actor}/{studio}/{number}", DIMENSIONS)).toBe("actor");
  });

  test("{actor}/{number} 一定命中「按演员」, 不会跑到「按演员(全部)」", () => {
    expect(matchDimensionId("{actor}/{number}", DIMENSIONS)).toBe("actor");
    expect(matchDimensionId("{actors}/{number}", DIMENSIONS)).toBe("actors");
  });

  test("精确命中优先于首占位符兜底", () => {
    const custom = [
      { id: "content_type", label: "按类型", template: "{content_type}/{number}" },
      { id: "special", label: "特殊", template: "{content_type}/{studio}/{number}" },
    ];
    expect(matchDimensionId("{content_type}/{studio}/{number}", custom)).toBe("special");
  });

  test("匹配不到 / 空模板 / 无维度列表返回空串", () => {
    expect(matchDimensionId("{unknown_thing}/{number}", DIMENSIONS)).toBe("");
    expect(matchDimensionId("static/path", DIMENSIONS)).toBe("");
    expect(matchDimensionId("", DIMENSIONS)).toBe("");
    expect(matchDimensionId(undefined, DIMENSIONS)).toBe("");
    expect(matchDimensionId("{actor}/{number}", [])).toBe("");
  });
});
