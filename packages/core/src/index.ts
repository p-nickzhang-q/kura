/**
 * core 的公开面 = 唯一的稳定 API。
 * GUI、CLI、未来的 MCP server 都只从这里导入; 内部文件路径不属于契约。
 */
export { AppError, EXIT, exitCodeName, isRetryable } from "./exit";
export type { ExitCode } from "./exit";

export { openRuntime, withRuntime } from "./runtime";
export { SCHEMA_VERSION } from "./db/schema";
export { reorderLibraries } from "./db/rows";
export type { Runtime, RuntimeOptions } from "./runtime";
export { resolvePaths } from "./paths";
export {
  DEFAULT_LAN_PORT,
  LAN_PORT_ATTEMPTS,
  authorizeLanRequest,
  buildLanUrls,
  classifyLanRoute,
  contentTypeForPath,
  generateLanToken,
  isPathWithinRoot,
  isValidLanToken,
  localIPv4Addresses,
  parseFileId,
  parseRangeHeader,
  resolveItemImagePath,
  resolveRegisteredVideoPath,
  resetLanHardwareEncoderCache,
  startLanServer,
  warmLanHardwareTranscode,
} from "./lan";
export type {
  LanRoute,
  LanServerInfo,
  RangeParseResult,
  StartLanServerOptions,
} from "./lan";
export { LanServiceController, createLanServiceController } from "./lan-service";
export type {
  LanServerOverrides,
  LanServiceOptions,
  LanServiceSnapshot,
  LanSettingsPatch,
} from "./lan-service";
export {
  buildLanPortOccupants,
  buildLanStartFailureMessage,
  buildOldKuraCleanupFailureMessage,
  classifyLanPortProcessName,
  collectProtectedPids,
  decideOldKuraCleanup,
  diagnoseWindowsLanPortOccupancy,
  parseLinuxProcStatParentPid,
  parseWindowsNetstatListeners,
  parseWindowsTasklistProcesses,
  resolveLanCleanupTimeouts,
  sanitizeProcessName,
  SYSTEM_PIDS,
  terminateLanProcess,
} from "./lan-port-diagnostic";
export type {
  CollectProtectedPidsOptions,
  ExecFileText,
  LanCleanupTimeouts,
  LanPortDiagnosticOptions,
  LanPortOccupant,
  LanPortProcessKind,
  LanStartFailureInput,
  OldKuraCleanupDecision,
  OldKuraCleanupFailureReason,
  OldKuraCleanupRefusalReason,
  OldKuraCleanupRefused,
  OldKuraCleanupTarget,
  TerminateFailureDetail,
  TerminateFailureReason,
  TerminateLanProcessContext,
  TerminateLanProcessOptions,
  TerminateLanProcessResult,
  TerminateMethod,
  WindowsPortListener,
} from "./lan-port-diagnostic";
export {
  MAX_PLAYBACK_BODY_BYTES,
  PLAYBACK_FINISHED_RATIO,
  PLAYBACK_RESUME_MIN_SEC,
  PLAYBACK_RESUME_TAIL_SEC,
  clampPlaybackPosition,
  getFileProgress,
  getPlaybackMap,
  isPlaybackFinished,
  isResumablePosition,
  recordPlayback,
  summarizeItemPlayback,
  summarizeItemsPlayback,
} from "./playback";
export type {
  ItemPlaybackSummary,
  PlaybackFileEntry,
  PlaybackProgress,
  PlaybackResume,
  RecordPlaybackInput,
} from "./playback";
export { resolveLlm, resolveTmdbEnv, translateEnabled } from "./config";
export { AUTO_PROXY, DEFAULT_SCRAPE_CONCURRENCY, EMPTY_SETTINGS, MAX_SCRAPE_CONCURRENCY, isDmmConfigured, loadSettings, maskSecret, maskSettings, normalizeCookie, normalizeScrapeConcurrency, proxyCandidates, resetProxyCache, resolveDmmEnv, resolveJavdbCookie, resolveProxy, probeTcpUrl, resolveProxyUrl, saveSettings, settingsPath } from "./config";
export type { ProbeOptions } from "./config";
export type { Settings } from "./config";
export type { Paths } from "./paths";
export { applyPathMappings, normalizePathMappings, resolveRealPath } from "./path-map";
export type { PathMapping } from "./path-map";
export type { Db, DbInfo } from "./db/driver";

export {
  CONTENT_TYPES,
  CONTENT_TYPE_LABEL,
  DOMAINS,
  DOMAIN_LABEL,
  LIBRARY_DOMAINS,
  LIBRARY_DOMAIN_LABEL,
  isDomain,
  isLibraryDomain,
} from "./domain/types";
export type { Domain, LibraryDomain } from "./domain/types";
export { chineseNumber, locateEpisode, locateMovie, parseEpisode, seasonFromDir, showDirOf } from "./domain/episodes";
export type { EpisodeInfo, EpisodeLocation } from "./domain/episodes";
export type {
  ContentType,
  FieldKey,
  FileInfo,
  ItemKey,
  Metadata,
  RawFields,
  SourceRecord,
} from "./domain/types";

export { DIMENSIONS, TEMPLATE_PLACEHOLDERS, dimensionTemplate, findDimension, templatePlaceholders, unknownPlaceholders } from "./domain/dimensions";
export type { Dimension } from "./domain/dimensions";

export {
  detectContentType,
  extractNumber,
  identify,
  DEFAULT_CRACKED_KEYWORDS,
  isCrackedName,
  isLocalKey,
  normalizeCrackedKeywords,
  isSiteKey,
  localItemKey,
  normalizeItemKey,
  normalizeText,
  parseFileInfo,
  siteKey,
} from "./domain/identify";
export { aggregate, mergeWithPinned } from "./domain/aggregate";
export { applyPlan, buildNfo, buildPlan, DIMENSION_FALLBACK, escapeXml, planTarget, renderTemplate, targetState } from "./domain/materialize";
export type { ApplyResult, Library, Plan, PlanEntry, PlanInput, TargetState } from "./domain/materialize";

export { defaultSources, DEFAULT_ROUTES, createRegistry, fixtureSource, routeFor, sourceAvailability } from "./sources";
export { buildUrl, createDmmSource, matchDmmItem, normalizeCode, toRawFields } from "./sources/dmm";
export { assertNotBlocked, assertNotLoginPage, createJavdbSource, parseDetail as parseJavdbDetail, parseSearch as parseJavdbSearch } from "./sources/javdb";
export {
  createTmdbClient,
  parseTmdbKey,
  redactKey,
  redactUrl,
  TMDB_BASE,
  toMovieFields,
  toSearchHits,
  toSeason,
  toShowFields,
} from "./sources/tmdb";
export type { TmdbClient, TmdbEnv, TmdbEpisode, TmdbSearchHit, TmdbSeason, TmdbShow } from "./sources/tmdb";
export { createJavbusSource, numberMatch, numberVariants, parseDetail, parseSearch, selectCandidateIndex } from "./sources/javbus";
export { contentIdCandidates, createJav321Source, stripTrailingActors } from "./sources/jav321";
export { PLOT_FALLBACK_SOURCES } from "./sources";
export type { SearchCandidate } from "./sources/javbus";
export type { DmmEnv, DmmItem, DmmResponse } from "./sources/dmm";
export type { DefaultSourcesOptions, Registry, Source, SourceConfig, SourceContext } from "./sources";
export { checkUpdate, compareVersion, UPDATE_REPO, type UpdateCheck } from "./update";
export { HttpClient } from "./net/http";
export type { FetchInit, FetchLike, HttpClientOptions, RequestOptions } from "./net/http";

export { createLibrary, defaultTemplateFor, deleteLibrary, findLibrary, listLibraries, pinnedFields, pruneOrphanItems, renameLibrary, rowToMetadata, updateLibraryOrganize, updateLibraryTemplate } from "./db/rows";
export { actorIndexDrift, setItemActors } from "./db/actors";
export type { DeleteLibraryResult, ItemRow, MediaFileRow } from "./db/rows";

export { countFiles, filePhase, listFiles, scan } from "./tasks/scan";
export { countPendingShows, episodeStats, listEpisodes, spreadAbsoluteEpisodes, pendingShowKeys, scrapeShow, scrapeShows, scrapeShowsTask } from "./tasks/scrape-show";
export type { EpisodeStats, EpisodeView } from "./tasks/scrape-show";
export type { ScrapeShowOptions, ScrapeShowReport, ScrapeShowsOptions, ScrapeShowsResult } from "./tasks/scrape-show";
export {
  bindDirectory,
  bindLocalDirectory,
  clearFileEpisode,
  countBindableDirs,
  countBindableKinds,
  countUnrecognized,
  listBindableDirs,
  listItemDirs,
  listUnrecognizedDirs,
  rebindItem,
  setDirectorySeason,
  setFileEpisode,
  unbindDirectory,
} from "./tasks/bind";
export type {
  BindableDir,
  BindResult,
  BindingSuggestion,
  ItemDir,
  LocalBindResult,
  RebindResult,
  UnrecognizedDir,
  UnrecognizedFile,
} from "./tasks/bind";
export { suggestBindings, suggestBindingsTask, suggestTargets } from "./tasks/suggest";
export type { SuggestOptions } from "./tasks/suggest";
export { guessTitleFromDir, matchConfidence, normalizeTitle, searchableGuess } from "./domain/title-guess";
export type { MatchConfidence, TitleGuess } from "./domain/title-guess";
export { hasNetworkSource, mergeNfoFields, syncNfo, syncNfoTask } from "./tasks/nfo-sync";
export type { NfoSyncEntry, NfoSyncOptions, NfoSyncProgress, NfoSyncReport } from "./tasks/nfo-sync";
export { exportTvNfo, exportTvNfoTask, listTvShows } from "./tasks/nfo-tv";
export type { TvNfoEntry, TvNfoOptions, TvNfoReport } from "./tasks/nfo-tv";
export { mergeTvNfo, renderEpisodeNfo, renderTvShowNfo } from "./domain/nfo-tv";
export type { EpisodeNfoFields, TvShowNfoFields, TvNfoRoot } from "./domain/nfo-tv";
export { nfoPathFor, nfoToMetadata, parseNfo, readNfo, updateNfoContent } from "./domain/nfo";
export type { NfoFields, NfoUpdate } from "./domain/nfo";
export type { MediaFileView } from "./tasks/scan";
export type { ScanEvent, ScanOptions, ScanReport } from "./tasks/scan";

export { countCracked, countExhausted, countItems, countPending, getItem, itemFacets, isItemSortField, listItemKeys, listItems, MAX_SCRAPE_ATTEMPTS, pendingKeys, scrape, scrapeKeysTask, scrapePending, scrapePendingTask } from "./tasks/scrape";
export { organizeTask, type OrganizeTaskOptions } from "./tasks/organize-task";
export { bindManyTask, type BindManyItem, type BindManyOptions, type BindManyResultItem } from "./tasks/bind-many";
export { openAliasEngine, createAliasEngine, parseAliasResponse, type AliasEngine, type AliasGuess } from "./llm/ai-title";
export {
  todoCounts,
  todoFlags,
  todoRecover,
  type TodoCounts,
  type TodoFlag,
  type TodoFlags,
} from "./tasks/todo";
export { markNfoWritten, nfoPending, readNfoBaseline } from "./db/nfo-baseline";
export { mergeItems, type MergeResult } from "./tasks/merge";
export { repairIndexPaths, type PathRepair, type PathRepairReport } from "./tasks/repair";
export {
  recoverFromNfo,
  tmdbKeyOf,
  type NfoRecoverEntry,
  type NfoRecoverReport,
} from "./tasks/nfo-recover";
export { parseTvNfo, type ParsedTvNfo, type TvNfoRootKind } from "./domain/nfo-tv-read";
export {
  assertLibraryMounted,
  bindVolume,
  relocateLibrary,
  volumeFingerprint,
  describeVolume,
  type RelocateReport,
} from "./db/volume";
export { countPendingTranslation, pendingTranslationKeys, translationStats, translateItem, repairTranslations, translateItemsTask, translatePending, translatePendingTask, type RepairReport, type TranslateBatchResult, type TranslateProgress } from "./tasks/translate";
export type { TranslateReport } from "./tasks/translate";
export { buildSystemPrompt, chatEndpoint, createTranslator, hasKana, needsTranslation, openTranslator, probeTranslator, TranslationCache } from "./llm/translate";
export type { LlmConfig, Translator } from "./llm/translate";
export type { ItemSort, ItemSortField, ItemView, ScrapeOptions, ScrapePendingOptions, ScrapePendingResult, ScrapeProgress, ScrapeReport, TaskScrapeOptions, TaskScrapeResult } from "./tasks/scrape";

export { detectRetypes, parseFieldList, parseListValue, retypeItem, updateItem } from "./tasks/item";
export { countFavorites, setFavorite, type FavoriteResult } from "./tasks/favorite";
export { countMissingPoster } from "./tasks/scrape";
export type { RetypeCandidate, UpdateItemOptions } from "./tasks/item";

export {
  cachedPanorama,
  cachedPoster,
  cachedThumb,
  cachedWideThumb,
  croppedCoverKey,
  downloadPoster,
  downloadResource,
  findResource,
  findResources,
  clearSidecarCache,
  clearSidecarCacheAsync,
  findSidecarImages,
  findSidecarImagesAsync,
  refillArtworkUrls,
  placeImagesBesideVideo,
  refererFor,
  resourceDir,
} from "./tasks/resources";
export type { LocalResource, PosterDownloadResult } from "./tasks/resources";

export { cancelTask, createTask, deleteTask, finishTask, getTask, listTasks, markRunning, pruneTasks, recoverInterrupted, retryTask, runTask, taskFailures, updateProgress, TASK_KEEP } from "./tasks/queue";
export type { TaskFailure, TaskRow, TaskRun, TaskStatus } from "./tasks/queue";
export { redact, TaskLog, taskLogFiles } from "./observability/task-log";

export { hasOrganizeWork, organize } from "./tasks/organize";
export { cleanupEmptyDirs, episodeBaseName, folderName, hasCleanupWork, hasOrganizeVideoWork, organizeVideo } from "./tasks/organize-video";
export type { CleanupReport, VideoOrganizeReport } from "./tasks/organize-video";
export type { OrganizeOptions, OrganizeReport } from "./tasks/organize";

// ---- 传输无关 service 层 (ADR 0028) ----
export {
  LAN_FACETS_DEFAULT_LIMIT,
  LAN_FACETS_MAX_LIMIT,
  LAN_FILTER_MULTI_LIMIT,
  LAN_FILTER_VALUE_MAX,
  LAN_UNTYPED_FILTER,
  LAN_UNTYPED_LABEL,
  getItemApi,
  listItemsApi,
  listItemsApiFromQuery,
  listLanItems,
  parseLanFilters,
  parseLanLibraryId,
  parseLanSort,
} from "./api/items";
export { facetsApi, facetsApiFromQuery, listLanFacets } from "./api/facets";
export type { FacetsApiInput } from "./api/facets";
export type { ListItemsApiInput } from "./api/items";
export { capabilitiesApi, probeOrganizeCapability } from "./api/capabilities";
export type { CapabilitiesInput, ServerCapabilities } from "./api/capabilities";
export { httpFor, sourcesFor, translatorFor, tmdbFor } from "./api/deps";
export type { ApiDeps } from "./api/deps";
export {
  lanLibrariesApi,
  libraryAddApi,
  libraryCleanupApi,
  libraryListApi,
  libraryRelocateApi,
  libraryRemoveApi,
  libraryRemovePreviewApi,
  libraryRenameApi,
  libraryReorderApi,
  libraryRepairPathsApi,
  librarySetOrganizeApi,
  librarySetTemplateApi,
} from "./api/libraries";
export type {
  LibraryAddInput,
  LibraryCleanupInput,
  LibraryIdInput,
  LibraryListInput,
  LibraryRelocateInput,
  LibraryRepairPathsInput,
  LibrarySetTemplateInput,
} from "./api/libraries";
export {
  appInfoApi,
  configGetApi,
  configSetApi,
  dmmTestApi,
  llmTestApi,
  proxyTestApi,
  tmdbSearchApi,
  tmdbSuggestApi,
  tmdbTestApi,
  updateCheckApi,
} from "./api/settings";
export type { AppInfoInput, ConfigSetInput, ConfigSetResult } from "./api/settings";
export {
  fileBindApi,
  fileBindLocalApi,
  fileBindManyApi,
  fileDirsApi,
  fileSetSeasonApi,
  fileUnrecognizedApi,
  itemDirsApi,
  itemEpisodesApi,
  itemMergeApi,
  itemRebindApi,
  itemSpreadSeasonsApi,
  itemUnbindApi,
  resourceFetchApi,
  scrapeKeysApi,
  scrapeShowApi,
  translateItemsApi,
} from "./api/video";
export type {
  FileBindInput,
  FileBindLocalInput,
  FileBindManyInput,
  FileDirsInput,
  FileSetSeasonInput,
  ScrapeKeysInput,
} from "./api/video";
export {
  filesUnparsedApi,
  itemFacetsApi,
  itemFavoriteApi,
  itemFilesApi,
  itemGetApi,
  itemKeysApi,
  itemListApi,
  itemRetypeApi,
  itemRetypeDetectApi,
  itemUpdateApi,
  nfoRecoverApi,
  todoCleanupApi,
  todoCountsApi,
  todoFlagsApi,
  todoRecoverApi,
} from "./api/item-admin";
export type { CoverTarget, ItemAdminDeps, ItemListInput, NfoRecoverInput } from "./api/item-admin";
export { fsListApi, parseBrowseRoots } from "./api/fs";
export type { FsListInput } from "./api/fs";
export { parseLanPlaybackPayload, recordPlaybackApi } from "./api/playback";
export type { LanPlaybackPayload, PlaybackApiResult } from "./api/playback";
export {
  MAX_CONCURRENT_TRANSCODES,
  TRANSCODE_MAX_BUFFER_SEC,
  LAN_TRANSCODE_HEADERS,
  buildCopyArgs,
  buildTranscodeArgs,
  clampTranscodeStart,
  parseLanStreamMode,
} from "./api/transcode";
export {
  HLS_PLAYLIST_PREFETCH_SEGMENTS,
  HLS_PREFETCH_AHEAD,
  HLS_PREFETCH_CONCURRENCY,
  HLS_SEGMENT_CACHE_MAX_BYTES,
  HLS_SEGMENT_CACHE_MAX_ENTRIES,
  HLS_SEGMENT_SEC,
  HLS_TS_BASE_OFFSET_SEC,
  LAN_HLS_PLAYLIST_HEADERS,
  LAN_HLS_SEGMENT_HEADERS,
  MAX_CONCURRENT_HLS_SEGMENTS,
  buildHlsPlaylist,
  buildHlsSegmentArgs,
  hlsSegmentCount,
  hlsSegmentTsOffset,
  parseHlsSegmentIndex,
} from "./api/hls";
export {
  LAN_FILE_CACHE_CONTROL,
  buildLanEtag,
  ifRangeMatches,
  isNotModified,
  lanResourceValidators,
  matchesIfNoneMatch,
  parseHttpDateSeconds,
  planLanFileResponse,
} from "./api/file-response";
export {
  classifyDirectPlay,
  detectTranscodeTools,
  probeMedia,
  resetMediaTranscodeCache,
  transcodeCapabilities,
} from "./api/media";
export type { LanImageKind, LanTranscodeCapabilities, MediaProbeInfo } from "./api/media";
export { RESOURCE_NAME_PATTERN, resolveResourceFile } from "./api/resource";
export {
  API_EVENT_CHANNELS,
  emitApiEvent,
  isApiEventChannel,
} from "./api/events";
export type { ApiEvent, ApiEventChannel, ApiEventSink } from "./api/events";
export {
  LOCK_HEARTBEAT_MS,
  LOCK_TTL_MS,
  LONG_TASK_LOCK,
  activeLongTask,
  cancelActiveLongTask,
  readLongTaskLock,
  releaseStaleLocks,
  withLongTaskLock,
} from "./api/locks";
export type { LongTaskLockRow } from "./api/locks";
export {
  getTaskDetailApi,
  listTasksApi,
  taskFailuresApi,
  nfoSyncApi,
  organizeApplyApi,
  organizePreviewApi,
  requireLibrary,
  retryTaskApi,
  scanStartApi,
  scrapeCancelApi,
  scrapePendingApi,
  stopTaskApi,
  translateCancelApi,
  translatePendingApi,
} from "./api/tasks";
export type {
  NfoSyncApiInput,
  ScrapePendingApiInput,
  ScanStartInput,
  TaskServiceDeps,
  TranslatePendingApiInput,
} from "./api/tasks";
export { handleKuraRequest } from "./lan";
export type { ApiHost, JsonValue, KuraRequestOptions } from "./api/types";
export type { MediaDescriptor } from "./api/resource";
