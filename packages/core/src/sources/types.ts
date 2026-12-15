import type { ContentType, ItemKey, RawFields } from "../domain/types";

export interface SourceContext {
  /** 离线样本目录; 只有 fixture 源使用。 */
  fixturesDir: string | null;
  /** 外部取消信号, 供会发请求的来源透传给 HttpClient。 */
  signal?: AbortSignal;
}

/**
 * 一个来源 = 一个纯数据获取器。无状态, HTTP 客户端从 context 注入。
 * 返回 null 表示"这个源没有这条", 与"源出错"区分开(后者抛异常)。
 */
export interface Source {
  id: string;
  label: string;
  /** todo 的源不参与刮削, 也不该被调用 —— 避免把未实现的代码伪装成可用。 */
  status: "ready" | "todo";
  contentTypes: ContentType[] | "all";
  /**
   * 这个源的详情页有没有简介栏。**默认有** —— 只有确定没有的才写 false。
   *
   * 它是刮削调度的依据: 路由里一个能提供简介的源都没有时, 补简介的 jav321 就
   * 不再等主路由跑完 (那是一次纯串行的往返, 占单条耗时的三成), 而是从一开始就并发。
   */
  providesPlot?: boolean;
  /** 缺哪些配置就无法工作(环境变量名), 供 `source list` 与 NEEDS_INPUT 报错共用。 */
  requirements(): string[];
  fetch(key: ItemKey, ctx: SourceContext): Promise<RawFields | null>;
}

export function sourceAvailability(source: Source): { status: "ready" | "todo" | "missing-config"; missing: string[] } {
  const missing = source.requirements();
  return { status: source.status === "todo" ? "todo" : missing.length > 0 ? "missing-config" : "ready", missing };
}

export interface Registry {
  list(): Source[];
  get(id: string): Source | undefined;
}

export function createRegistry(sources: Source[]): Registry {
  const byId = new Map(sources.map((source) => [source.id, source]));
  return {
    list: () => sources,
    get: (id) => byId.get(id),
  };
}
