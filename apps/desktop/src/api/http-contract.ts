/**
 * 「KuraApi 方法 ↔ 服务端 HTTP 路由」覆盖清单 (ADR 0028 P3 验收项)。
 *
 * 这份表是契约测试用的清单: tests/kura-api-routes.test.ts 用它守
 *  (a) preload 暴露的每个方法都被覆盖 (要么发请求, 要么是桌面专属/本地 no-op);
 *  (b) 清单里的每条路由都被 packages/server 的路由分类器识别。
 * 实际请求实现见 http.ts (路径模板与这里一致)。
 */
export interface KuraHttpRouteEntry {
  method: "GET" | "POST";
  /** 示例具体路径 (带 :id 的地方用 1 示例), 路由分类器可直接识别。 */
  path: string;
}

export const KURA_HTTP_ROUTE_TABLE: Readonly<Record<string, readonly KuraHttpRouteEntry[]>> = {
  // 元信息 / 能力位 / 目录浏览 / 设置
  info: [{ method: "GET", path: "/api/app-info" }],
  capabilities: [{ method: "GET", path: "/api/capabilities" }],
  fsList: [{ method: "GET", path: "/api/fs/list" }],
  configGet: [{ method: "GET", path: "/api/config" }],
  configSet: [{ method: "POST", path: "/api/config" }],
  checkUpdate: [{ method: "GET", path: "/api/update-check" }],
  openDataDir: [{ method: "POST", path: "/api/data/open" }],
  revealFile: [{ method: "POST", path: "/api/files/reveal" }],

  // 库管理
  libraries: [{ method: "GET", path: "/api/libraries" }],
  addLibrary: [{ method: "POST", path: "/api/library/add" }],
  renameLibrary: [{ method: "POST", path: "/api/library/rename" }],
  removeLibrary: [{ method: "POST", path: "/api/library/remove" }],
  relocateLibrary: [{ method: "POST", path: "/api/library/relocate" }],
  setLibraryTemplate: [{ method: "POST", path: "/api/library/set-template" }],
  setLibraryOrganize: [{ method: "POST", path: "/api/library/set-organize" }],
  reorderLibraries: [{ method: "POST", path: "/api/library/reorder" }],
  repairPaths: [{ method: "POST", path: "/api/library/repair-paths" }],
  cleanupLibrary: [{ method: "POST", path: "/api/library/cleanup" }],

  // 影视域绑定
  bindableDirs: [{ method: "POST", path: "/api/file/dirs" }],
  unrecognizedDirs: [{ method: "POST", path: "/api/file/unrecognized" }],
  bindDir: [{ method: "POST", path: "/api/file/bind" }],
  bindLocalDir: [{ method: "POST", path: "/api/file/bind-local" }],
  bindMany: [{ method: "POST", path: "/api/file/bind-many" }],
  setDirSeason: [{ method: "POST", path: "/api/file/set-season" }],
  itemDirs: [{ method: "POST", path: "/api/item/dirs" }],
  itemEpisodes: [{ method: "POST", path: "/api/item/episodes" }],
  spreadSeasons: [{ method: "POST", path: "/api/item/spread-seasons" }],
  rebindItem: [{ method: "POST", path: "/api/item/rebind" }],
  unbindItem: [{ method: "POST", path: "/api/item/unbind" }],
  mergeItem: [{ method: "POST", path: "/api/item/merge" }],

  // 条目 / 待办 / NFO
  items: [{ method: "POST", path: "/api/items/query" }],
  itemKeys: [{ method: "POST", path: "/api/items/keys" }],
  item: [{ method: "POST", path: "/api/items/get" }],
  itemFacets: [{ method: "POST", path: "/api/items/facets" }],
  itemFiles: [{ method: "POST", path: "/api/item/files" }],
  unparsedFiles: [{ method: "POST", path: "/api/files/unparsed" }],
  updateItem: [{ method: "POST", path: "/api/item/update" }],
  favoriteItem: [{ method: "POST", path: "/api/item/favorite" }],
  retypeItem: [{ method: "POST", path: "/api/item/retype" }],
  retypeDetect: [{ method: "POST", path: "/api/item/retype-detect" }],
  todoCounts: [{ method: "POST", path: "/api/todo/counts" }],
  todoFlags: [{ method: "POST", path: "/api/todo/flags" }],
  todoCleanup: [{ method: "POST", path: "/api/todo/cleanup" }],
  todoRecover: [{ method: "POST", path: "/api/todo/recover" }],
  recoverNfo: [{ method: "POST", path: "/api/nfo/recover" }],
  syncNfo: [{ method: "POST", path: "/api/nfo-sync" }],

  // 刮削 / 翻译 / 整理 / 资源
  tmdbTest: [{ method: "POST", path: "/api/tmdb/test" }],
  tmdbSearch: [{ method: "POST", path: "/api/tmdb/search" }],
  tmdbSuggest: [{ method: "POST", path: "/api/tmdb/suggest" }],
  scrapeShow: [{ method: "POST", path: "/api/scrape/show" }],
  scrapeKeys: [{ method: "POST", path: "/api/scrape/keys" }],
  scrapePending: [{ method: "POST", path: "/api/scrape" }],
  cancelScrape: [{ method: "POST", path: "/api/scrape/cancel" }],
  translatePending: [{ method: "POST", path: "/api/translate" }],
  translateItems: [{ method: "POST", path: "/api/translate/items" }],
  cancelTranslate: [{ method: "POST", path: "/api/translate/cancel" }],
  scan: [{ method: "POST", path: "/api/scan" }],
  organizePreview: [{ method: "POST", path: "/api/organize/preview" }],
  organizeApply: [{ method: "POST", path: "/api/organize/apply" }],
  fetchPoster: [{ method: "POST", path: "/api/resource/fetch" }],

  // 自检
  testLlm: [{ method: "POST", path: "/api/llm/test" }],
  testDmm: [{ method: "POST", path: "/api/dmm/test" }],
  proxyTest: [{ method: "POST", path: "/api/proxy/test" }],

  // 任务
  tasks: [{ method: "GET", path: "/api/tasks" }],
  stopTask: [{ method: "POST", path: "/api/tasks/1/cancel" }],
  retryTask: [{ method: "POST", path: "/api/tasks/1/retry" }],
  taskFailures: [{ method: "GET", path: "/api/tasks/1/failures" }],

  // 事件订阅 (7 个业务通道共享一条 SSE 流)
  onScanEvent: [{ method: "GET", path: "/api/events" }],
  onScrapeProgress: [{ method: "GET", path: "/api/events" }],
  onTranslateProgress: [{ method: "GET", path: "/api/events" }],
  onNfoProgress: [{ method: "GET", path: "/api/events" }],
  onOrganizeProgress: [{ method: "GET", path: "/api/events" }],
  onSuggestProgress: [{ method: "GET", path: "/api/events" }],
  onBindProgress: [{ method: "GET", path: "/api/events" }],

  // 图片 URL 由服务端图片/资源路由提供
  imageUrl: [
    { method: "GET", path: "/api/image" },
    { method: "GET", path: "/api/resource" },
  ],
};

/**
 * 桌面专属 / 本地 no-op 方法: 浏览器没有对应 HTTP 路由 (窗口控制、内嵌 LAN 开关、窗口状态)。
 * 其余方法必须出现在 KURA_HTTP_ROUTE_TABLE 里。
 */
export const KURA_LOCAL_ONLY_METHODS: readonly string[] = [
  "minimizeWindow",
  "toggleMaximizeWindow",
  "closeWindow",
  "isWindowMaximized",
  "toggleDevTools",
  "onWindowState",
  "lanPlayStatus",
  "lanPlayStart",
  "lanPlayStop",
  "lanPlaySetHardware",
];
