import { describe, expect, test } from "bun:test";
import {
  displayTitle,
  itemMetaLine,
  itemMetaParts,
  paletteItemSub,
  posterInitial,
} from "../apps/desktop/src/components/itemPresentation";

/** 列表 / 海报墙 / 命令面板共用的条目展示纯函数。 */
describe("条目展示: 标题与占位", () => {
  test("displayTitle: 去掉开头的番号, 保留正文", () => {
    expect(displayTitle({ number: "MIMK-182", title: "MIMK-182 住院期间的事情" })).toBe("住院期间的事情");
    expect(displayTitle({ number: "abc-123", title: "ABC-123: 标题" })).toBe("标题");
    expect(displayTitle({ number: "ABC-123", title: "ABC-123-标题" })).toBe("标题");
  });

  test("displayTitle: 没标题给「未刮削」, 标题就是番号时不清空", () => {
    expect(displayTitle({ number: "ABC-123" })).toBe("未刮削");
    expect(displayTitle({ number: "ABC-123", title: "ABC-123" })).toBe("ABC-123");
    expect(displayTitle({ number: "ABC-123", title: "别的东西" })).toBe("别的东西");
  });

  test("posterInitial: 取第一个真正的字母/数字/汉字, 跳过符号", () => {
    expect(posterInitial({ number: "ABC-123", title: "《黑神话：悟空》" })).toBe("黑");
    expect(posterInitial({ number: "ABC-123", title: "the movie" })).toBe("T");
    expect(posterInitial({ number: "ABC-123", title: "123 号" })).toBe("1");
    // 全是符号: 退回番号首字
    expect(posterInitial({ number: "mimk-182", title: "——《》" })).toBe("M");
    // 番号也空: 给个占位符, 不能空着
    expect(posterInitial({ number: "", title: "……" })).toBe("?");
  });
});

describe("条目展示: 识别信息行", () => {
  test("日期 / 时长 / 标签 / 原文标题 全部出现, 用 ` / ` 连接", () => {
    expect(
      itemMetaLine({
        number: "ABC-123",
        title: "中文标题",
        titleOriginal: "日本語タイトル",
        release_date: "2023-05-01",
        duration_min: 120,
        tags: ["剧情", "高清"],
      }),
    ).toBe("2023-05-01 / 120 分钟 / 剧情 / 高清 / 日本語タイトル");
  });

  test("缺失字段不留空分隔符", () => {
    expect(itemMetaLine({ number: "ABC-123" })).toBe("");
    expect(itemMetaLine({ number: "ABC-123", duration_min: 90 })).toBe("90 分钟");
    expect(itemMetaLine({ number: "ABC-123", release_date: "  ", duration_min: 0, tags: ["  "] })).toBe("");
    expect(itemMetaLine({ number: "ABC-123", release_date: "2020-01-01", tags: ["单人"] })).toBe(
      "2020-01-01 / 单人",
    );
  });

  test("标签最多 3 个 (可调), 超出的丢掉", () => {
    expect(itemMetaParts({ number: "ABC-123", tags: ["a", "b", "c", "d", "e"] })).toEqual(["a", "b", "c"]);
    expect(itemMetaParts({ number: "ABC-123", tags: ["a", "b", "c", "d"] }, 2)).toEqual(["a", "b"]);
  });

  test("原文标题与标题相同 (或只有空白) 时不重复显示", () => {
    expect(itemMetaLine({ number: "ABC-123", title: "Same Title", titleOriginal: "Same Title" })).toBe("");
    expect(itemMetaLine({ number: "ABC-123", title: "Same Title", titleOriginal: "  " })).toBe("");
    expect(itemMetaLine({ number: "ABC-123", title: "中文", titleOriginal: "日本語" })).toBe("日本語");
  });
});

describe("命令面板条目副行", () => {
  test("片商 + 演员 (最多 2 个)", () => {
    expect(paletteItemSub({ number: "ABC-123", studio: "S1", actors: ["演员甲", "演员乙", "演员丙"] })).toBe(
      "S1 / 演员甲、演员乙",
    );
    expect(paletteItemSub({ number: "ABC-123", actors: ["演员甲"] })).toBe("演员甲");
    expect(paletteItemSub({ number: "ABC-123", studio: "S1" })).toBe("S1");
    expect(paletteItemSub({ number: "ABC-123" })).toBe("");
    expect(paletteItemSub({ number: "ABC-123", studio: " ", actors: ["", " "] })).toBe("");
  });
});
