import type { KuraApi, KuraCapabilities } from "./types";

/**
 * Electron 传输 (ADR 0028 P3): 包现有 `window.kura` (preload), 行为与改动前逐字一致 ——
 * 不改通道名、入参、返回值形状, 桌面交互 (目录对话框 / 确认弹窗 / 打开文件) 全由主进程做。
 *
 * 这是渲染层里唯一允许直接摸 `window.kura` 的文件 (grep 守卫测试)。
 */
export function detectIpcBridge(): KuraBridge | null {
  if (typeof window === "undefined") return null;
  const bridge = window.kura;
  return bridge ?? null;
}

const DESKTOP_CAPABILITIES: KuraCapabilities = {
  ffmpeg: true,
  ffprobe: true,
  transcode: true,
  revealInFolder: true,
  organizeAvailable: true,
  organizeReason: null,
};

export function createIpcApi(bridge: KuraBridge): KuraApi {
  return {
    transport: "ipc",
    hasToken: true,
    capabilities: async () => ({ ...DESKTOP_CAPABILITIES }),
    imageUrl: (url) => url ?? null,
    fsList: async () => {
      throw new Error("桌面端使用系统目录选择框");
    },
    info: () => bridge.info(),
    libraries: () => bridge.libraries(),
    // root 只在 HTTP 传输使用; 桌面保持原先「弹系统目录选择框」的行为。
    addLibrary: (domain, _root) => bridge.addLibrary(domain),
    bindableDirs: (libraryId, paging) => bridge.bindableDirs(libraryId, paging),
    tmdbSearch: (kind, query) => bridge.tmdbSearch(kind, query),
    tmdbTest: (probeId) => bridge.tmdbTest(probeId),
    tmdbSuggest: (libraryId, kind, dirs, ai) => bridge.tmdbSuggest(libraryId, kind, dirs, ai),
    onSuggestProgress: (callback) => bridge.onSuggestProgress(callback),
    onOrganizeProgress: (callback) => bridge.onOrganizeProgress(callback),
    onBindProgress: (callback) => bridge.onBindProgress(callback),
    bindMany: (libraryId, items) => bridge.bindMany(libraryId, items),
    unrecognizedDirs: (libraryId, limit) => bridge.unrecognizedDirs(libraryId, limit),
    repairPaths: (libraryId) => bridge.repairPaths(libraryId),
    relocateLibrary: (libraryId, root) => bridge.relocateLibrary(libraryId, root),
    todoCounts: (libraryId) => bridge.todoCounts(libraryId),
    todoFlags: (libraryId) => bridge.todoFlags(libraryId),
    todoCleanup: (libraryId) => bridge.todoCleanup(libraryId),
    todoRecover: (libraryId) => bridge.todoRecover(libraryId),
    recoverNfo: (libraryId, apply) => bridge.recoverNfo(libraryId, apply),
    bindLocalDir: (libraryId, dir, paths, title, type) => bridge.bindLocalDir(libraryId, dir, paths, title, type),
    bindDir: (libraryId, dir, key, paths, season) => bridge.bindDir(libraryId, dir, key, paths, season),
    itemEpisodes: (key) => bridge.itemEpisodes(key),
    itemDirs: (key) => bridge.itemDirs(key),
    setDirSeason: (libraryId, dir, season, key) => bridge.setDirSeason(libraryId, dir, season, key),
    spreadSeasons: (key, dir) => bridge.spreadSeasons(key, dir),
    rebindItem: (key, newKey) => bridge.rebindItem(key, newKey),
    unbindItem: (key) => bridge.unbindItem(key),
    mergeItem: (from, into) => bridge.mergeItem(from, into),
    favoriteItem: (key, favorite) => bridge.favoriteItem(key, favorite),
    scrapeShow: (key) => bridge.scrapeShow(key),
    scan: (libraryId, options) => bridge.scan(libraryId, options),
    removeLibrary: (libraryId) => bridge.removeLibrary(libraryId),
    reorderLibraries: (ids) => bridge.reorderLibraries(ids),
    renameLibrary: (libraryId, name) => bridge.renameLibrary(libraryId, name),
    setLibraryTemplate: (libraryId, dimension) => bridge.setLibraryTemplate(libraryId, dimension),
    setLibraryOrganize: (libraryId, enabled) => bridge.setLibraryOrganize(libraryId, enabled),
    scrapePending: (limit) => bridge.scrapePending(limit),
    cancelScrape: () => bridge.cancelScrape(),
    onScrapeProgress: (callback) => bridge.onScrapeProgress(callback),
    translatePending: (limit) => bridge.translatePending(limit),
    translateItems: (keys) => bridge.translateItems(keys),
    cancelTranslate: () => bridge.cancelTranslate(),
    onTranslateProgress: (callback) => bridge.onTranslateProgress(callback),
    items: (params) => bridge.items(params),
    itemKeys: (params) => bridge.itemKeys(params),
    itemFacets: (params) => bridge.itemFacets(params),
    item: (number) => bridge.item(number),
    unparsedFiles: (params) => bridge.unparsedFiles(params),
    minimizeWindow: () => bridge.minimizeWindow(),
    toggleMaximizeWindow: () => bridge.toggleMaximizeWindow(),
    closeWindow: () => bridge.closeWindow(),
    isWindowMaximized: () => bridge.isWindowMaximized(),
    toggleDevTools: () => bridge.toggleDevTools(),
    onWindowState: (callback) => bridge.onWindowState(callback),
    revealFile: (path) => bridge.revealFile(path),
    proxyTest: () => bridge.proxyTest(),
    itemFiles: (key) => bridge.itemFiles(key),
    retypeItem: (key, contentType) => bridge.retypeItem(key, contentType),
    retypeDetect: (apply) => bridge.retypeDetect(apply),
    openDataDir: () => bridge.openDataDir(),
    checkUpdate: () => bridge.checkUpdate(),
    syncNfo: (input) => bridge.syncNfo(input),
    onNfoProgress: (callback) => bridge.onNfoProgress(callback),
    tasks: (limit) => bridge.tasks(limit),
    stopTask: (id) => bridge.stopTask(id),
    retryTask: (id, onlyFailed) => bridge.retryTask(id, onlyFailed),
    taskFailures: (id, limit) => bridge.taskFailures(id, limit),
    updateItem: (input) => bridge.updateItem(input),
    scrapeKeys: (keys) => bridge.scrapeKeys(keys),
    fetchPoster: (key) => bridge.fetchPoster(key),
    cleanupLibrary: (libraryId, apply) => bridge.cleanupLibrary(libraryId, apply),
    organizePreview: (libraryId) => bridge.organizePreview(libraryId),
    organizeApply: (libraryId) => bridge.organizeApply(libraryId),
    configGet: () => bridge.configGet(),
    lanPlayStatus: () => bridge.lanPlayStatus(),
    lanPlayStart: () => bridge.lanPlayStart(),
    lanPlayStop: () => bridge.lanPlayStop(),
    lanPlaySetHardware: (enabled) => bridge.lanPlaySetHardware(enabled),
    configSet: (patch) => bridge.configSet(patch),
    testDmm: (probe) => bridge.testDmm(probe),
    testLlm: () => bridge.testLlm(),
    onScanEvent: (callback) => bridge.onScanEvent(callback),
  };
}
