import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { load } from "cheerio";
import { join } from "node:path";
import { AppError, EXIT } from "../src/exit";
import { assertNotLoginPage, javdbSearchTerms, parseDetail, parseSearch } from "../src/sources/javdb";

const fixtures = join(import.meta.dir, "fixtures");
const detailHtml = readFileSync(join(fixtures, "javdb-detail.html"), "utf8");
const searchHtml = readFileSync(join(fixtures, "javdb-search.html"), "utf8");

const LOGIN_PAGE = `<html><body>
  <form action="/user_sessions" method="post"><input type="password" name="password"></form>
</body></html>`;

/** 现在 JavDB 的登录页: 标题是「登入 | JavDB …」, 根本没有 user_sessions 字样。 */
const LOGIN_PAGE_NEW = `<html><head><title> 登入 | JavDB 成人影片數據庫 </title></head><body>
  <form class="auth-view" method="post" action="/auth/signin"><input type="password" name="password"></form>
</body></html>`;

/** 已登录 / 公开页面也带着隐藏登录弹窗 (`is-hidden`) 和 /auth/signin 表单 —— 不能当成登录页 */
const PUBLIC_PAGE_WITH_HIDDEN_AUTH_MODAL = `<html><head><title> JavDB 成人影片數據庫 </title></head><body>
  <nav><a href="/auth/signin">登入</a></nav>
  <form class="auth-view is-hidden" method="post" action="/auth/signin"><input type="password" name="password"></form>
  <a class="box" href="/v/abc"><div class="video-title"><strong>ABC-123</strong></div></a>
</body></html>`;

/** 公开页面: 导航里也有「登入」字样, 不能误判成登录页 */
const PUBLIC_PAGE_WITH_LOGIN_LINK = `<html><head><title> JavDB 成人影片數據庫 </title></head><body>
  <nav><a href="/users/sign_in">登入</a></nav>
  <a class="box" href="/v/abc"><div class="video-title"><strong>ABC-123</strong></div></a>
</body></html>`;

describe("parseDetail", () => {
  test("行式布局的字段都能解析", () => {
    const fields = parseDetail(detailHtml, "https://javdb.com/v/ZY5eq")!;
    expect(fields).not.toBeNull();
    expect(fields.title).toBe("示例标题");
    expect(fields.release_date).toBe("2024-01-02");
    expect(fields.duration_min).toBe(120);
    expect(fields.studio).toBe("片商A");
    expect(fields.series).toBe("系列A");
    expect(fields.directors).toEqual(["导演A"]);
    expect(fields.tags?.length).toBeGreaterThan(0);
    expect(fields.tags?.[0]).toBe("标签1");
  });

  test("演员包含女优与男优 (页面用 class 区分, 这里不建模性别)", () => {
    const fields = parseDetail(detailHtml, "https://javdb.com/v/ZY5eq")!;
    expect(fields.actors?.length).toBe(3);
    expect(fields.actors?.[0]).toBe("演员1");
  });

  test("没有发行商行时 label 为空, 不硬编", () => {
    const fields = parseDetail(detailHtml, "https://javdb.com/v/ZY5eq")!;
    expect(fields.label).toBeUndefined();
  });

  test("封面同时用作海报 (JavDB 只给一张图)", () => {
    const fields = parseDetail(detailHtml, "https://javdb.com/v/ZY5eq")!;
    expect(fields.cover_urls?.[0]).toStartWith("https://");
    expect(fields.poster_urls?.[0]).toBe(fields.cover_urls?.[0]);
  });

  test("没有番号或标题就返回 null", () => {
    expect(parseDetail("<html><body>nothing</body></html>")).toBeNull();
    expect(parseDetail(detailHtml.replace(/data-clipboard-text="[^"]*"/g, ""))).toBeNull();
  });
});

describe("登录页识别", () => {
  test("登录表单 → NEEDS_INPUT, 并给出可行动提示", () => {
    const error = (() => {
      try {
        assertNotLoginPage(load(LOGIN_PAGE));
        return null;
      } catch (err) {
        return err;
      }
    })();

    expect(error).toBeInstanceOf(AppError);
    expect((error as AppError).exitCode).toBe(EXIT.NEEDS_INPUT);
    expect((error as AppError).message).toContain("登录");
  });

  test("正常页面不会被误判", () => {
    expect(() => parseDetail(detailHtml)).not.toThrow();
  });

  test("新版登录页 (/auth/signin) 同样识别为需要登录", () => {
    const error = (() => {
      try {
        assertNotLoginPage(load(LOGIN_PAGE_NEW));
        return null;
      } catch (err) {
        return err;
      }
    })();
    expect(error).toBeInstanceOf(AppError);
    expect((error as AppError).exitCode).toBe(EXIT.NEEDS_INPUT);
    // 报错要能告诉人去哪儿修
    expect((error as AppError).message).toContain("登录");
    expect((error as AppError).details?.configKey).toBe("javdbCookie");
    expect(() => parseSearch(LOGIN_PAGE_NEW)).toThrow(AppError);
  });

  test("公开页面导航里有「登入」字样不算登录页", () => {
    expect(() => assertNotLoginPage(load(PUBLIC_PAGE_WITH_LOGIN_LINK))).not.toThrow();
    expect(parseSearch(PUBLIC_PAGE_WITH_LOGIN_LINK).map((c) => c.number)).toEqual(["ABC-123"]);
  });

  test("带了 cookie 还看到登录页: 文案说的是失效, 不是没配", () => {
    const error = (() => {
      try {
        assertNotLoginPage(load(LOGIN_PAGE_NEW), true);
        return null;
      } catch (err) {
        return err;
      }
    })();
    expect(error).toBeInstanceOf(AppError);
    expect((error as AppError).exitCode).toBe(EXIT.NEEDS_INPUT);
    expect((error as AppError).message).toContain("失效");
    expect((error as AppError).details?.configKey).toBe("javdbCookie");
  });

  test("正常页面里藏着 /auth/signin 登录弹窗也不算 (只有标题才是判据)", () => {
    expect(() => assertNotLoginPage(load(PUBLIC_PAGE_WITH_HIDDEN_AUTH_MODAL))).not.toThrow();
    expect(parseSearch(PUBLIC_PAGE_WITH_HIDDEN_AUTH_MODAL).map((c) => c.number)).toEqual(["ABC-123"]);
  });
});

const BLOCKED_PAGE = `<html><body>Due to copyright restrictions, access to this site is prohibited in the country where your internet is located.</body></html>`;

describe("地区封锁页", () => {
  test("封锁页给出 NEEDS_INPUT 而不是 NOT_FOUND", () => {
    const error = (() => {
      try {
        parseSearch(BLOCKED_PAGE);
        return null;
      } catch (err) {
        return err;
      }
    })();
    expect(error).toBeInstanceOf(AppError);
    expect((error as AppError).exitCode).toBe(EXIT.NEEDS_INPUT);
    expect((error as AppError).message).toContain("地区");
  });

  test("详情页同样识别", () => {
    expect(() => parseDetail(BLOCKED_PAGE)).toThrow(AppError);
  });
});

describe("parseSearch", () => {
  test("从结果卡片取 URL 与番号, 且地址是绝对的", () => {
    const candidates = parseSearch(searchHtml);
    expect(candidates.length).toBeGreaterThan(1);
    expect(candidates[0]!.number).toBe("ABC-123");
    expect(candidates[0]!.url).toStartWith("https://javdb.com/v/");
  });

  test("登录页的搜索结果直接报 NEEDS_INPUT", () => {
    expect(() => parseSearch(LOGIN_PAGE)).toThrow(AppError);
  });
});


describe("日期号的下划线写法", () => {
  test("071316-003 与 071316_003 都搜一次; 普通番号只搜一次", () => {
    expect(javdbSearchTerms("071316-003")).toEqual(["071316-003", "071316_003"]);
    expect(javdbSearchTerms("080616_355")).toEqual(["080616_355", "080616-355"]);
    expect(javdbSearchTerms("SSIS-001")).toEqual(["SSIS-001"]);
    expect(javdbSearchTerms("FC2-PPV-1234567")).toEqual(["FC2-PPV-1234567"]);
  });
});
