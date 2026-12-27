<script setup lang="ts">
import { computed, inject, nextTick, onMounted, onUnmounted, ref, watch } from "vue";
import { refreshCapabilities } from "./api/capabilities";
import { KURA_API_KEY } from "./api/context";
import type { KuraCapabilities } from "./api/types";
import { lanPlayerHref, readStoredToken, setStoredToken } from "./api/token";
import { subscribeKuraEvents } from "./composables/useKuraEvents";
import AppTitleBar from "./components/AppTitleBar.vue";
import TokenGate from "./components/TokenGate.vue";
import PathPickerModal from "./components/PathPickerModal.vue";
import CoverThumb from "./components/CoverThumb.vue";
import { displayTitle, itemMetaLine, paletteItemSub, posterInitial } from "./components/itemPresentation";
import { matchDimensionId } from "./components/libraryDimension";
import {
  PALETTE_SEARCH_DEBOUNCE_MS,
  PALETTE_SEARCH_LIMIT,
  filterPaletteActions,
  paletteEmptyText,
  stepPaletteIndex,
} from "./components/paletteSearch";

const api = inject(KURA_API_KEY)!;

/** 图片 URL 统一出口: 桌面 kura-res/kura-file, 浏览器 /api/image|resource + token。 */
function imageUrl(url: string | null | undefined): string | null {
  return api.imageUrl(url);
}

const TYPE_LABEL: Record<string, string> = {
  censored: "有码",
  uncensored: "无码",
  fc2: "FC2",
  chinese: "国产",
  amateur: "素人",
  western: "欧美",
  anime: "动漫",
  ugc: "UGC（本地）",
};

/**
 * 番号条目能改的内容类型。
 *
 * `ugc` 也在 TYPE_LABEL 里(列表要显示它), 但它是"本地条目"的标记, 只在手动加入时写入,
 * 不给已有条目改过去 —— 所以这里剔掉, 避免下拉里出现一个点了就报错的选项。
 */
const AV_TYPE_LABEL = Object.fromEntries(Object.entries(TYPE_LABEL).filter(([value]) => value !== "ugc"));

/** 任务类型/状态的中文名。库里的值是英文枚举, 不该直接印给人看。 */
const TASK_TYPE_LABEL: Record<string, string> = {
  "scrape.pending": "刮削 (待处理)",
  "scrape.keys": "刮削 (选中)",
  "translate.pending": "翻译 (待处理)",
  "translate.items": "翻译 (选中)",
  "nfo.sync": "同步 NFO",
  "nfo.tv": "同步 NFO (影视)",
  "bind.suggest": "找绑定建议",
  "bind.many": "绑定并刮削",
  organize: "整理",
};

const TASK_STATUS_LABEL: Record<string, string> = {
  queued: "排队",
  running: "进行中",
  done: "完成",
  failed: "失败",
  cancelled: "已取消",
  interrupted: "中断",
};

const FIELD_LABEL: Record<string, string> = {
  title: "标题",
  plot: "简介",
  release_date: "发行日期",
  duration_min: "时长(分钟)",
  studio: "片商",
  label: "厂牌",
  series: "系列",
  directors: "导演",
  actors: "演员",
  tags: "标签",
  poster_urls: "海报",
  cover_urls: "封面",
  thumb_urls: "缩略图",
};

const FIELDS = Object.keys(FIELD_LABEL);
/** 这三个字段存的是原始 URL, 详情里改显示"有没有缓存" */
const IMAGE_FIELDS = ["poster_urls", "cover_urls", "thumb_urls"];

const info = ref<KuraAppInfo | null>(null);
const libraries = ref<KuraLibrary[]>([]);
const selectedId = ref<number | null>(null);
/**
 * 拖动排序的状态。
 *
 * 不用 HTML5 dragstart/drop: 库行本身就是 `<button>`, Chromium 里从按钮上按下拖动
 * 不会触发父元素的 dragstart, 结果是"拖不动也没提示"。自己用 pointer 事件 + 6px 阈值
 * 区分"点一下"和"拖一下", 点击语义完全不受影响。
 */
const dragId = ref<number | null>(null);
const dragOverId = ref<number | null>(null);
/** 被拖那行相对原位置的位移 —— 有它整行才跟着鼠标走, 而不是只有一个半透明标记。 */
const dragOffset = ref(0);
let dragOrigin: { id: number; y: number; active: boolean } | null = null;
const items = ref<KuraItem[]>([]);
/**
 * 默认落在「待办」而不是「条目」。
 *
 * 边界很容易忘: 这软件的使用节奏是"扫一次 → 认一批 → 刮一屏 → 整理一次",
 * 而条目列表只是结果。以前一进来是 3,883 行的列表, 却要自己去侧栏「更多操作」
 * 里找下一步该点哪个。
 */
type BaseTab = "todo" | "items" | "unparsed" | "plan" | "tasks" | "settings";
const DETAIL_TAB_PREFIX = "detail:";
type DetailTabId = `${typeof DETAIL_TAB_PREFIX}${string}`;

function detailTabId(key: string): DetailTabId {
  return `${DETAIL_TAB_PREFIX}${key}`;
}
const tab = ref<BaseTab | DetailTabId>("todo");

/**
 * 「未识别」「整理预览」不再是常驻 tab(它们是从待办进去的一次性页面), 但**进去过就要留着**。
 *
 * 事故: 在整理预览里看清单 → 切到「任务」看进度 → 回不去了, 只能再回待办点那一行,
 * 而且整理预览一旦重新进入就要重新算计划。所以按"打开过的页面"处理: 进过一次就挂在
 * tab 条上(带 ×), 直到人自己关掉。
 */
const openViews = ref<Array<"unparsed" | "plan">>([]);

function openView(view: "unparsed" | "plan"): void {
  if (!openViews.value.includes(view)) openViews.value = [...openViews.value, view];
  tab.value = view;
}

function closeView(view: "unparsed" | "plan"): void {
  openViews.value = openViews.value.filter((item) => item !== view);
  if (tab.value === view) tab.value = "todo";
}

/** 打开过的页面在 tab 条上的名字。 */
function viewLabel(view: "unparsed" | "plan"): string {
  if (view === "unparsed") {
    return isVideoMode.value ? `未识别 (${treeStats.value.dirs})` : `未识别 (${unparsedCount.value})`;
  }
  return "整理预览";
}

/**
 * 详情页开在 tab 条上，可以同时开多个（一个条目一个 tab）。
 *
 * 每个 tab 自己存一份详情状态（条目、季/集、锁定确认、刮削反馈…），切走再回来内容还在；
 * 关闭 tab 时连同这份状态一起删掉。tab 顺序单独记 key 列表。
 */
interface DetailTabState {
  /** tab 上的短标签（编号 · 短标题；过长由 CSS 截断）。 */
  label: string;
  item: KuraItem | null;
  episodeView: { key: string; episodes: KuraEpisode[]; stats: KuraEpisodeStats } | null;
  itemDirs: { dir: string; files: number; episodeFrom: number | null; episodeTo: number | null; season: number | null }[];
  seasonDraft: Record<string, string | number>;
  revealDirs: { dir: string; files: number }[] | null;
  unbindConfirm: boolean;
  scrapedNote: string;
  rescraping: boolean;
  /** 同一 tab 并发刷新时只让最后一次落地。 */
  loadSeq: number;
}
const detailTabs = ref<string[]>([]);
const detailStates = ref<Record<string, DetailTabState>>({});
const activeDetailKey = computed<string | null>(() => {
  const current = tab.value;
  return current.startsWith(DETAIL_TAB_PREFIX) ? current.slice(DETAIL_TAB_PREFIX.length) : null;
});
const isDetailTab = computed(() => activeDetailKey.value !== null);
const activeDetailState = computed<DetailTabState | null>(() => {
  const key = activeDetailKey.value;
  return key ? (detailStates.value[key] ?? null) : null;
});
/**
 * 当前激活详情 tab 的视图字段（computed 转发到该 tab 自己的状态）。
 *
 * 模板和函数照旧读写 detail / episodeView / ……，切换 tab 只是换指向；
 * 按 tab 分开存也避免切走后异步结果写花另一个 tab。
 */
const detail = computed<KuraItem | null>({
  get: () => activeDetailState.value?.item ?? null,
  set: (value) => {
    const state = activeDetailState.value;
    if (state) state.item = value;
  },
});
const episodeView = computed<DetailTabState["episodeView"]>({
  get: () => activeDetailState.value?.episodeView ?? null,
  set: (value) => {
    const state = activeDetailState.value;
    if (state) state.episodeView = value;
  },
});
const itemDirs = computed<DetailTabState["itemDirs"]>(() => activeDetailState.value?.itemDirs ?? []);
const EMPTY_SEASON_DRAFT: Record<string, string | number> = {};
const seasonDraft = computed<DetailTabState["seasonDraft"]>(() => activeDetailState.value?.seasonDraft ?? EMPTY_SEASON_DRAFT);
const revealDirs = computed<DetailTabState["revealDirs"]>({
  get: () => activeDetailState.value?.revealDirs ?? null,
  set: (value) => {
    const state = activeDetailState.value;
    if (state) state.revealDirs = value;
  },
});
/** 解绑要二次确认: 条目没文件指向时会被删掉, 刮削结果跟着没了, 没有撤销。 */
const unbindConfirm = computed<boolean>({
  get: () => activeDetailState.value?.unbindConfirm ?? false,
  set: (value) => {
    const state = activeDetailState.value;
    if (state) state.unbindConfirm = value;
  },
});
const scrapedNote = computed<string>({
  get: () => activeDetailState.value?.scrapedNote ?? "",
  set: (value) => {
    const state = activeDetailState.value;
    if (state) state.scrapedNote = value;
  },
});
/** 「重新刮削」进行中 / 结果 —— 就显示在按钮那一行, 别指望人滚到页面顶部看。 */
const rescraping = computed<boolean>({
  get: () => activeDetailState.value?.rescraping ?? false,
  set: (value) => {
    const state = activeDetailState.value;
    if (state) state.rescraping = value;
  },
});

const busy = ref(false);
/** 启动/刷新过程中的错误, 直接显示在界面顶部 —— 白屏最不该让人去猜。 */
const errors = ref<string[]>([]);
const error = ref<string | null>(null);
const note = ref<string | null>(null);
const plan = ref<KuraPlan | null>(null);
/** 整理计划的人话提醒(认不出集号、没有缓存海报…)。 */
const planWarnings = ref<string[]>([]);
const events = ref<KuraScanEvent[]>([]);
const confirmApply = ref(false);

const picked = ref<string[]>([]);
const page = ref(0);
/** 正在改名的库 id 与草稿 (Electron 的渲染进程没有 window.prompt, 只能自己做行内输入)。 */
const renamingId = ref<number | null>(null);
const renameDraft = ref("");
/** 库里编辑表单里的「允许整理」草稿: 与名字一起在点 ✓ 时提交, 取消则丢弃。 */
const renameOrganizeDraft = ref(true);
/**
 * 改名输入框的引用。
 *
 * 用回调 ref 而不是 `ref="renameInput"`: 这个 input 在 `v-for` 里, 同名 ref 会被收集成
 * **数组**, 于是 `renameInput.value?.select()` 直接抛 "is not a function"。
 * 一次只可能有一行在改名, 所以回调只会在那一行拿到元素。
 */
const renameInput = ref<HTMLInputElement | null>(null);
function bindRenameInput(el: unknown): void {
  renameInput.value = (el as HTMLInputElement | null) ?? null;
}
/** 页码输入框的草稿值: 输入过程中不立即跳页, 回车/失焦才跳。 */
const pageInput = ref("1");
/**
 * 条目页的两种呈现: 列表 (核对字段、批量操作) / 海报墙 (浏览、找片)。
 *
 * 存 localStorage 而不是配置: 这是**看的人**的习惯, 不是这台机器的设置 ——
 * 写进 config.json 会跟着库一起同步, 换个人用同一份配置就被改了。
 */
const viewMode = ref<"list" | "wall">(localStorage.getItem("kura.view") === "wall" ? "wall" : "list");
/**
 * 一页多少条。海报墙一屏能站 30+ 张, 还用 100 条就白瞎了网格。
 *
 * 用 computed 而不是换页函数里各算一套: `pageCount` / `refreshItems` 都直接读它,
 * 只要这里变了, 页码越界检查会自动跟上。
 */
const pageSize = computed(() => (viewMode.value === "wall" ? 60 : 100));
const itemTotal = ref(0);
/**
 * 当前生效的筛选条件。空对象 = 不过滤。键名与 core 的 listItems 选项一致。
 *
 * 标签和演员**不在这张表里**: 那张表是「字段 = 一个值」。标签可多选(同时包含, AND)、
 * 演员可多选(任一, OR), 各自一个数组 —— 塞进"一个 key 一个字符串"的表里迟早要打架。
 */
type FilterKey = "q" | "type" | "actor" | "studio" | "label" | "series" | "director" | "tag" | "state";
type SingleFilterKey = Exclude<FilterKey, "actor" | "tag">;
const FILTERABLE_SINGLE: string[] = ["studio", "label", "series"];
const LIST_FIELDS: string[] = ["actors", "directors", "tags"];
const FILTER_LABEL: Record<FilterKey, string> = {
  q: "关键词",
  type: "类型",
  actor: "演员",
  studio: "片商",
  label: "厂牌",
  series: "系列",
  director: "导演",
  tag: "标签",
  state: "状态",
};
const filters = ref<Partial<Record<SingleFilterKey, string>>>({});
/** 标签多选: 每个都要有 (AND) */
const tagFilters = ref<string[]>([]);
/** 演员多选: 任一命中 (OR) */
const actorFilters = ref<string[]>([]);
/** 筛选抽屉开没开 */
const filterDrawer = ref(false);
/** 抽屉里的候选值 (每个维度的取值 + 条数), 开抽屉时按当前库取一次 */
const facets = ref<KuraFacets | null>(null);
const tagQuery = ref("");
const actorQuery = ref("");
/**
 * 抽屉自己的滚动位置: 标签/演员候选值动辄几百个, 每次关掉再开就跳回顶部很难受。
 * 抽屉是 v-if 渲染的, 元素一销毁 scrollTop 就没了 —— 关之前记在 JS 里, 开完再放回去。
 */
const drawerBody = ref<HTMLElement | null>(null);
let drawerScrollTop = 0;
function rememberDrawerScroll(event: Event): void {
  drawerScrollTop = (event.target as HTMLElement).scrollTop;
}
/** 抽屉里那几组"单选、直接对应 items 某一列"的维度。标签/演员单独写(多选 + 搜索框)。 */
const FACET_GROUPS = [
  { key: "studios", label: "片商", filter: "studio" },
  { key: "labels", label: "厂牌", filter: "label" },
  { key: "series", label: "系列", filter: "series" },
  { key: "directors", label: "导演", filter: "director" },
] as const;
/**
 * 列表排序。点表头切换: 第一次升序, 再点倒序, 第三次回到默认(按文件加入顺序倒序)。
 * 空值永远排最后 (core 里处理), 所以"未刮削"不会占满第一页。
 */
type SortField = "number" | "title" | "studio" | "release" | "duration" | "updated";
const sort = ref<{ field: SortField; desc: boolean } | null>(null);
const SORT_LABEL: Record<SortField, string> = {
  number: "番号",
  title: "标题",
  studio: "片商",
  release: "发行日期",
  duration: "时长",
  updated: "更新时间",
};
/** 表头点击: 升 → 降 → 取消。 */
function toggleSort(field: SortField): void {
  const current = sort.value;
  if (!current || current.field !== field) sort.value = { field, desc: false };
  else if (!current.desc) sort.value = { field, desc: true };
  else sort.value = null;
  page.value = 0;
  void refreshItems();
}

function sortState(field: SortField): "none" | "ascending" | "descending" {
  if (sort.value?.field !== field) return "none";
  return sort.value.desc ? "descending" : "ascending";
}
const hasFilters = computed(
  () =>
    Object.keys(filters.value).length > 0 ||
    tagFilters.value.length > 0 ||
    actorFilters.value.length > 0 ||
    onlyFavorites.value ||
    onlyMissing.value ||
    onlyCracked.value,
);
/** 「筛选 (N)」按钮上的数字: 有几个条件在生效 (标签/演员按个数算, 不是按组)。 */
const activeFilterCount = computed(
  () =>
    Object.keys(filters.value).length +
    tagFilters.value.length +
    actorFilters.value.length +
    (onlyFavorites.value ? 1 : 0) +
    (onlyMissing.value ? 1 : 0) +
    (onlyCracked.value ? 1 : 0),
);
/** 当前选中的库是不是影视域; 全部库时为 null (按 av 的界面走)。 */
const currentDomain = computed<"av" | "video" | null>(() => {
  if (selectedId.value === null) return null;
  return libraries.value.find((library) => library.id === selectedId.value)?.domain ?? "av";
});
/** 影视模式的界面分支 (电影与剧集在同一个域里, 由条目类型再分)。 */
const isVideoMode = computed(() => currentDomain.value === "video");
/** 盘上有、但不在声明集列表里的集数 —— 集号对不上的信号。 */
const undeclaredCount = computed(() => (episodeView.value?.episodes ?? []).filter((ep) => ep.undeclared).length);

/** 详情页按季分组。 */
const seasonGroups = computed(() => {
  const groups = new Map<number, KuraEpisode[]>();
  for (const episode of episodeView.value?.episodes ?? []) {
    const list = groups.get(episode.season) ?? [];
    list.push(episode);
    groups.set(episode.season, list);
  }
  return [...groups.entries()].sort((a, b) => a[0] - b[0]).map(([season, episodes]) => ({ season, episodes }));
});
/** 首次读库还没回来 —— 和"库里确实空"是两件事, 不能混成一个空状态。 */
const firstLoad = ref(true);
/**
 * 正在跑的那一行任务(库里 status = running)。
 *
 * 有些任务没有逐条事件可发(影视刮削是"一部剧一次请求", 进度由任务行自己推进),
 * 所以进度条必须能从任务行读, 不能只依赖 IPC 事件。
 */
const liveTask = computed(() => tasks.value.find((task) => task.status === "running") ?? null);
/** 长任务进度: 优先用实时事件, 没有就退回任务行的已处理/总数。 */
const taskProgress = computed(() => {
  const active = progress.value ?? translateProgress.value ?? nfoProgress.value;
  if (active?.total) return { index: active.index, total: active.total };
  const task = liveTask.value;
  if (task && task.total > 0) return { index: task.processed, total: task.total };
  return null;
});
const taskPercent = computed(() =>
  taskProgress.value ? Math.min(100, Math.round((taskProgress.value.index / taskProgress.value.total) * 100)) : 0,
);
const searchDraft = ref("");
/**
 * 传给 IPC 的数组一律过这里。
 *
 * Vue 的响应式数组是 Proxy, `ipcRenderer.invoke` 的结构化克隆克隆不了它 ——
 * 报错是难懂的 "An object could not be cloned"。这个坑踩过三次(nfo 番号、翻译选中、绑定),
 * 所以留一个显式函数, 让"要转普通值"这件事在调用处看得见。
 */
function plainArray<T>(values: readonly T[] | undefined): T[] {
  return values ? [...values] : [];
}

/** 刷新请求的序号, 用来丢弃乱序返回的旧结果。 */
let refreshSeq = 0;
/**
 * 在途的 item:list 请求数(用计数而不是布尔: 内部会自我递归重取一页)。
 *
 * 主进程算一页是同步的, 没法取消 —— 连点「下一页」只会让请求排队, 每个排队请求
 * 都要重跑一遍全表计数, 越点越慢。所以直接在途期间禁用翻页。
 * 这**不是**用长任务锁翻页: 锁的只是 64ms 量级的列表请求本身。
 */
const listInFlight = ref(0);
const listBusy = computed(() => listInFlight.value > 0);
/** 遮罩里的大图地址; null = 没在放大。 */
const zoom = ref<string | null>(null);
const lightboxEl = ref<HTMLElement | null>(null);
watch(zoom, (value) => {
  if (value) void nextTick(() => lightboxEl.value?.focus());
});
const proxyTest = ref<{
  configured: string;
  effective: string;
  configuredReachable: boolean | null;
  reachable: string[];
} | null>(null);
const llmTest = ref<{ ok: boolean; model: string; endpoint: string; sample: string } | null>(null);
const translateProgress = ref<{ index: number; total: number; key: string; error?: string } | null>(null);
const pendingTotal = ref(0);
const exhaustedTotal = ref(0);
const favoritesTotal = ref(0);
/** 缓存里没有海报的条目数 —— 「补图」按钮上的那个数字。 */
const missingTotal = ref(0);
/**
 * 只看缺封面。
 *
 * 与收藏同理: 这是开关不是「字段 = 值」, 所以单独一个 ref, 不塞进 filters ——
 * 塞进去会让 clearFilters 与计数口径都变浑。
 */
const onlyMissing = ref(false);
/** 破解版条目数 —— 「破解 N」入口上的数字。 */
const crackedTotal = ref(0);
/**
 * 只看破解版。
 *
 * 判定依据是**原始文件名**(扫描时就记进 media_files.orig_name 了), 不是当前路径 ——
 * 整理改名之后文件名里已经没有关键字了。
 */
const onlyCracked = ref(false);
/** 只看收藏。布尔而不是塞进 filters: 那张表是「字段 = 值」的字符串。 */
const onlyFavorites = ref(false);
const pageCount = computed(() => Math.max(1, Math.ceil(itemTotal.value / pageSize.value)));
/**
 * 切去详情 tab 会把条目列表 (v-if) 卸载, `.list` 重新挂载后 scrollTop 不会自己回来。
 * 滚动时随手记下, 回到条目 tab 再放回去; 其余状态 (viewMode/筛选/搜索/页码/多选) 都是 ref, 本来就还在。
 */
const listEl = ref<HTMLElement | null>(null);
let listScrollTop = 0;
function rememberListScroll(event?: Event): void {
  const target = event?.target as HTMLElement | null | undefined;
  const el = target ?? listEl.value;
  if (el) listScrollTop = el.scrollTop;
}

const tabStripEl = ref<HTMLElement | null>(null);
let tabStripWheelEl: HTMLElement | null = null;

/**
 * 让当前激活的 tab 滚进 tab 条可视区。
 *
 * 只改 tab 条自己的 scrollLeft（按左右边界补差），不调用页面级滚动 ——
 * 避免专注在别处的页面或外层容器被带着纵向跳。
 */
function revealActiveTab(): void {
  const strip = tabStripEl.value;
  if (!strip) return;
  const active = strip.querySelector<HTMLElement>("button.on");
  if (!active) return;
  // 详情/未识别 tab 是「标签 + ×」一组，整组滚进来才看得到关闭按钮
  const target = active.closest<HTMLElement>(".tab-pair") ?? active;
  const stripRect = strip.getBoundingClientRect();
  const rect = target.getBoundingClientRect();
  if (rect.left < stripRect.left) {
    strip.scrollLeft -= stripRect.left - rect.left;
  } else if (rect.right > stripRect.right) {
    strip.scrollLeft += rect.right - stripRect.right;
  }
}

/** tab 条上的竖向滚轮转成横向滚动；触控板/滚轮自带的 deltaX 保持原生，不做二次滚动。 */
function onTabStripWheel(event: WheelEvent): void {
  const strip = event.currentTarget as HTMLElement | null;
  if (!strip) return;
  if (event.deltaX !== 0 || event.deltaY === 0) return;
  // 没有溢出时不必拦滚轮
  if (strip.scrollWidth <= strip.clientWidth) return;
  event.preventDefault();
  const delta = event.deltaMode === WheelEvent.DOM_DELTA_LINE ? event.deltaY * 16 : event.deltaY;
  strip.scrollLeft += delta;
}
/** 详情页的「返回条目」: 进入时把焦点移过来, 键盘用户不至于还留在被换掉的列表里。 */
const detailBackEl = ref<HTMLButtonElement | null>(null);
/**
 * 详情页头图 (banner) 用哪张图: 有完整展开图 (番号域 = 包装展开图原图, 影视域 = TMDB 横版 backdrop)
 * 就用它作背景; 没有就退回竖版封面 (CSS 里模糊 + 遮罩), 都没有就是纯色渐变头部。
 *
 * 只作界面展示/放大: 整理与 Emby 的 poster 位仍然用裁好的竖版封面, 不受这里影响。
 */
const detailHasPanorama = computed(() => Boolean(detail.value?.panoramaUrl));
const detailCoverUrl = computed<string | null>(() => imageUrl(detail.value?.coverUrl));
const detailPanoramaUrl = computed<string | null>(() => imageUrl(detail.value?.panoramaUrl));
const detailBannerUrl = computed<string | null>(() => detailPanoramaUrl.value ?? detailCoverUrl.value ?? null);
/** 列表里高亮那条正在详情页里的 (模板里 v-else 分支读 detail 会被收窄成 never, 所以单给一个 computed) */
const detailKey = computed(() => detail.value?.key ?? null);
const dimension = ref("");
const unparsedFiles = ref<{ path: string; size: number; libraryId: number }[]>([]);
/**
 * 影视库的未识别页 = 一棵树: 目录一层, 文件一层。
 *
 * 平铺候选看不出"这些文件属于哪个目录", 而"这是剧还是散装视频"恰恰要看目录内容;
 * 反过来只能整目录绑又会把一目录 12 部互不相关的电影写进同一个 TMDB id。
 * 所以两层都给动作: 整目录 / 单个文件, 各自可以匹配 TMDB 或手动加入。
 */
const unrecognizedDirs = ref<KuraUnrecognizedDir[]>([]);
/** 哪些目录展开了。默认展开小目录, 几百个文件的大目录折起来。 */
const expandedDirs = ref<Record<string, boolean>>({});
const treeQuery = ref("");
/** 候选总数(分页用): 真库里可能有上百个电影候选。 */
/** 候选分类计数(剧 / 电影), 给工具栏说人话用。 */
/** 候选筛选: 真库里电影候选可能几百个, 和剧混在一起看不过来。 */
/** 未识别树的筛选; 默认"全部" —— 一进来就被筛掉一半, 反而看不见该修的那类。 */
const bindKind = ref<"" | "tv" | "movie">("");
/** 正在等确认删除的库 id (就地两段式确认, 不弹 window.confirm)。 */
const removingId = ref<number | null>(null);
/** 建库菜单: 先选域, 再选目录 (域决定识别方式, 事后改不了)。 */
const libMenu = ref(false);
/** 绑定对话框: 搜 TMDB → 选一部 → 绑整个目录。 */
const bindDialog = ref<{
  /** rebind 模式下没有候选(条目已经绑好了), 只用来显示标题。 */
  dir: KuraBindableDir | null;
  kind: "tv" | "movie";
  query: string;
  hits: KuraTmdbHit[];
  busy: boolean;
  /** rebind = 给已绑定条目换一个身份; bind = 把未绑定的候选绑上。 */
  mode?: "bind" | "rebind";
  /** rebind 模式: 要改的条目身份。 */
  rebindKey?: string;
  /** rebind 模式下的标题(条目当前名)。 */
  label?: string;
  /** 强制季号(同一部剧拆成多个目录时用): 空 = 按文件名/目录自动。 */
  season: string | number;
} | null>(null);

/** 手动加入库: 手边没人认得出的东西 (UPC 投稿、自录素材) 也能进库, 只是没有来源。 */
const localDialog = ref<{
  dir: KuraBindableDir;
  title: string;
  type: "movie" | "tv";
  busy: boolean;
} | null>(null);

/*
 * 每行"改成第 N 季"的输入值在 DetailTabState.seasonDraft 里（按详情 tab 分开存）。
 * 注意: `<input type="number">` 上的 v-model 会被 Vue 转成 number(looseToNumber),
 * 所以它可能是 string, 也可能是 number —— 一律用 numberDraft() 读, 别直接 .trim()
 */
/** 待绑定目录的搜索建议 (dir → 建议)。批量找建议的结果, 不是决定。 */
const suggestions = ref<Record<string, KuraBindingSuggestion>>({});
/** 勾选要绑的建议 (dir 列表)。 */
const suggestPicked = ref<string[]>([]);
const suggestBusy = ref(false);
/** 批量找建议的进度: 一个目录一次 TMDB 往返, 没有进度就像卡死。 */
const suggestProgress = ref<{ index: number; total: number; dir: string } | null>(null);
/** 绑定并刮削的进度(同一个动作可能要几分钟)。 */
const bindProgress = ref<{ index: number; total: number; dir: string } | null>(null);
/** 自绘标题栏: 窗口是否最大化(按钮图标要跟着变)。 */
const windowMaximized = ref(false);

/** 浏览器传输时隐藏桌面专属交互 (能力位 / 传输) 与 token 门禁状态。 */
const caps = ref<KuraCapabilities | null>(null);
const isWeb = computed(() => api.transport === "http");
/** 网页版专属: 用当前访问 token 拼出 `/lan` 远程播放页地址; 桌面端不显示这个入口。 */
const remotePlayUrl = computed(() => (isWeb.value ? lanPlayerHref(readStoredToken()) : null));
const canReveal = computed(() => api.transport === "ipc" && caps.value?.revealInFolder !== false);
const organizeBlockedReason = computed(() =>
  isWeb.value && caps.value?.organizeAvailable === false
    ? caps.value.organizeReason ?? "媒体卷是只读的或尚未挂载"
    : null,
);
const authState = ref<"checking" | "missing" | "invalid" | "ok">(api.transport === "ipc" ? "ok" : "checking");

/** 浏览器目录选择弹窗 (桌面走系统对话框, 不用它)。 */
const pathPicker = ref<
  | { mode: "add"; domain: "av" | "video"; title: string }
  | { mode: "relocate"; libraryId: number; title: string; initialPath?: string }
  | null
>(null);

/** 整理的进度: 搬文件 + 写 nfo + 复制图片, 三项加起来动辄上千。 */
const organizeProgress = ref<{ index: number; total: number; key: string } | null>(null);
const unparsedCount = ref(0);
const unparsedPage = ref(0);
const unparsedPageSize = 100;
const progress = ref<{ index: number; total: number; key: string; ok: boolean } | null>(null);
const tasks = ref<KuraTask[]>([]);
/** 展开的那条任务的失败清单: 只有点开时才去读 jsonl */
const openTaskId = ref<number | null>(null);
const taskFailureList = ref<KuraTaskFailure[]>([]);
/** 正在跑的任务叫什么 —— 任务页顶部那张"当前任务"卡片用它 */
const runningLabel = ref<string>("");
const nfoProgress = ref<{ index: number; total: number; key: string } | null>(null);
const nfoDialog = ref<{
  open: boolean;
  phase: "preview" | "running" | "done";
  report: KuraNfoSyncReport | null;
  errorsOnly: boolean;
}>({ open: false, phase: "preview", report: null, errorsOnly: false });
/** 有多少个条目的 .nfo 还没和库对齐 (扫描/刮削后算出来, 点一下就去同步) */
const nfoHint = ref(0);

/* ---- 待办页 ---- */
const todoCounts = ref<KuraTodoCounts | null>(null);
/** 检查更新的结果; null = 还没点过。只在用户点按钮时才有值, 不做启动自动检查。 */
const updateCheck = ref<{
  current: string;
  latest: string | null;
  newer: boolean;
  url: string | null;
  publishedAt: string | null;
  error: string | null;
} | null>(null);
const updateChecking = ref(false);
const todoFlags = ref<KuraTodoFlags | null>(null);
/**
 * 「空目录」那一行单独问: 它要遍历目录树 (2 万目录约两秒), 和上面两行并行但不互相拖。
 * null = 预算内没走完, 界面画 `…`。
 */
const todoCleanup = ref<boolean | null>(null);
const todoLoading = ref(false);
/** 快速切库时防止旧库的数字晚一步写回来。 */
let todoSeq = 0;
/** 上一轮还在跑时不叠新的: 早退判据很快, 但连点侧栏也会攒一串请求。 */
let todoFlagsRunning = false;

/**
 * 「从 NFO 恢复」的数字 —— 单独一路, 不等那个 12 秒的整理计划。
 *
 * 它只读未绑定文件旁边的 nfo(实测一两秒), 而 `todoPlans` 要遍历全部文件跑整理计划
 * 再逐份比对 nfo。以前两者捆在一起, 结果是"换电脑第一眼要看的那行"排在 12 秒之后,
 * 用户看到的就是"没有这个功能"。
 */
const todoRecoverData = ref<{
  shows: number;
  movies: number;
  locals: number;
  files: number;
  unbound: number;
  needsScan: boolean;
} | null>(null);

/* ---- 侧栏「⋯」与命令面板 ---- */
const moreOpen = ref(false);
const paletteOpen = ref(false);
const paletteQuery = ref("");
const paletteIndex = ref(0);
const paletteInput = ref<HTMLInputElement | null>(null);
/** 面板里「条目」命中的结果 (异步搜库, 防抖 180ms)。 */
const paletteItemHits = ref<KuraItem[]>([]);
const paletteItemLoading = ref(false);
let paletteSearchTimer: number | null = null;
/** 每发一次搜索/关面板就 +1: 晚回来的旧响应认得出自己过期了。 */
let paletteSearchSeq = 0;

const config = ref<KuraConfig | null>(null);
/** 手机局域网播放的状态 (ADR 0012): null = 还没查到。 */
const lanPlay = ref<KuraLanPlayStatus | null>(null);
const lanBusy = ref(false);
const apiIdInput = ref("");
const affiliateInput = ref("");
const proxyInput = ref("");
const llmBaseUrlInput = ref("");
const llmApiKeyInput = ref("");
/** 影视来源 (TMDB) 的 key 输入框; 留空表示不改。 */
const tmdbKeyInput = ref("");
const tmdbTest = ref<KuraTmdbTest | null>(null);
const llmModelInput = ref("");
const translateOn = ref(false);
/** 刮削时顺手下图 (只进本地缓存; 整理时才复制到媒体目录)。 */
const saveImagesOn = ref(true);
/** 找建议时是否让模型补别名(ADR 0010)。只对"一条都没搜到"的候选生效。 */
const suggestAliasesOn = ref(true);
const scrapeConcurrencyInput = ref(3);
/** 「破解」关键字表 (逗号分隔的输入框)。判定看原始文件名。 */
const crackedKeywordsInput = ref("");
/** JavDB 的 Cookie。回显的是脱敏值 (••••后四位), 改了才提交。 */
const javdbCookieInput = ref("");
const dmmTest = ref<KuraDmmTest | null>(null);

let unsubscribeEvents: (() => void) | null = null;

/** 把选好的目录接回建库/搬库根 (浏览器 token 模式经 /api/fs/list 选路径)。 */
async function onPathPicked(path: string): Promise<void> {
  const picker = pathPicker.value;
  pathPicker.value = null;
  if (!picker) return;
  if (picker.mode === "add") {
    await finishAddLibrary(picker.domain, path);
    return;
  }
  const library = libraries.value.find((entry) => entry.id === picker.libraryId) ?? selected.value;
  if (!library) return;
  await relocateLibraryTo(library, path);
}

function applyToken(token: string): void {
  const saved = setStoredToken(token);
  if (!saved) return;
  // token 已落到 localStorage; 重新加载让 API 客户端用新 token 建起来
  window.location.reload();
}

const selected = computed(() => libraries.value.find((library) => library.id === selectedId.value) ?? null);

/* ---- 移动端窄屏: 侧栏抽屉 ----
   ≤768px 时侧栏不再占位, 变成从左侧滑出的抽屉 (CSS 在文件末尾的窄屏断点里)。
   isNarrow 用 matchMedia 跟踪而不只靠 CSS: 回到宽屏时要自动收起抽屉, 桌面窗口拉窄同理。 */
const sideOpen = ref(false);
/* 初始值直接问 matchMedia, 免得首帧按宽屏画一下再跳成抽屉 */
const isNarrow = ref(window.matchMedia("(max-width: 768px)").matches);
let narrowMql: MediaQueryList | null = null;

function onNarrowChange(event: MediaQueryListEvent): void {
  isNarrow.value = event.matches;
  if (!event.matches) sideOpen.value = false;
}

onMounted(async () => {
  tabStripWheelEl = tabStripEl.value;
  tabStripWheelEl?.addEventListener("wheel", onTabStripWheel, { passive: false });
  narrowMql = window.matchMedia("(max-width: 768px)");
  isNarrow.value = narrowMql.matches;
  narrowMql.addEventListener("change", onNarrowChange);
  window.addEventListener("pointerdown", onWindowPointerDown, true);
  // 渲染进程里的未捕获异常也显示出来 (以前只在 DevTools 里能看到)
  window.addEventListener("keydown", onKeydown);
  window.addEventListener("error", (event) => errors.value.push(`界面错误: ${event.message}`));
  window.addEventListener("unhandledrejection", (event) => {
    const reason = event.reason;
    errors.value.push(`请求失败: ${reason instanceof Error ? reason.message : String(reason)}`);
  });
  // 先探测能力位 / 浏览器 token: 无 token / 错 token 时直接给明确提示, 不发起一屏报错
  if (api.transport === "http") {
    if (!api.hasToken) {
      authState.value = "missing";
      return;
    }
    authState.value = "checking";
    try {
      caps.value = await api.capabilities();
      authState.value = "ok";
    } catch (err) {
      const status = (err as { status?: number } | null)?.status;
      if (status === 404) {
        authState.value = "invalid";
        return;
      }
      errors.value.push(`读取服务状态: ${err instanceof Error ? err.message : String(err)}`);
      authState.value = "ok";
    }
  } else {
    try {
      caps.value = await api.capabilities();
    } catch {
      // 桌面能力位拿不到不影响既有界面
    }
    authState.value = "ok";
  }
  unsubscribeEvents = subscribeKuraEvents(api, {
    onScanEvent: (event) => {
      events.value = [event, ...events.value].slice(0, 200);
    },
    onTranslateProgress: (update) => {
      translateProgress.value = { index: update.index, total: update.total, key: update.key, error: update.error };
    },
    onNfoProgress: (update) => {
      nfoProgress.value = { index: update.index, total: update.total, key: update.key };
    },
    onWindowState: (state) => {
      windowMaximized.value = state.maximized;
    },
    onOrganizeProgress: (update) => {
      organizeProgress.value = update;
    },
    onBindProgress: (update) => {
      bindProgress.value = update;
    },
    onSuggestProgress: (update) => {
      suggestProgress.value = update;
    },
    onScrapeProgress: (update) => {
      progress.value = update;
      // 每 5 条刷一次当前页: 刮到的结果立刻可见, 又不会每条都去查库。
      if (update.index > 0 && update.index % 5 === 0) void refreshItems();
    },
  });
  void api.isWindowMaximized().then((maximized) => {
    windowMaximized.value = maximized;
  });
  await refreshAll();
});

// 切到「待办」时才去读磁盘算贵数字；切回条目 tab 时把列表滚动位置放回去；
// 任何方式改 tab 都把激活 tab 滚进可视区（watch 不 immediate，初始加载不会动滚动位置）
watch(tab, async (value) => {
  if (value === "todo") void refreshTodo();
  await nextTick();
  revealActiveTab();
  if (value === "items" && listEl.value) listEl.value.scrollTop = listScrollTop;
});

onUnmounted(() => {
  stopTasksPolling();
  tabStripWheelEl?.removeEventListener("wheel", onTabStripWheel);
  tabStripWheelEl = null;
  narrowMql?.removeEventListener("change", onNarrowChange);
  narrowMql = null;
  window.removeEventListener("pointerdown", onWindowPointerDown, true);
  window.removeEventListener("keydown", onKeydown);
  unsubscribeEvents?.();
  unsubscribeEvents = null;
});

/**
 * 一次刷新全部面板。
 *
 * 每个接口单独 try: 以前任意一个失败 (比如多了个新字段让后端算错) 会中断整条链,
 * 表现成"升级后数据全没了" —— 实际只是界面没渲染出来。
 */
async function refreshAll(): Promise<void> {
  const step = async <T>(label: string, run: () => Promise<T>): Promise<T | null> => {
    try {
      return await run();
    } catch (err) {
      errors.value.push(`${label}: ${err instanceof Error ? err.message : String(err)}`);
      return null;
    }
  };

  errors.value = [];
  // 这几个互不依赖, 一起发。原来是一条一条 await: 切库要排队走完 7 个 IPC,
  // 每个几十毫秒, 累计起来就是"点了没反应"的那半秒。
  const [nextInfo, nextConfig, nextLibraries, nextTasks, nextLanPlay, nextCaps] = await Promise.all([
    step("读取状态", () => api.info()),
    step("读取配置", () => api.configGet()),
    step("读取媒体库", () => api.libraries()),
    step("读取任务", () => api.tasks(20)),
    step("读取手机播放状态", () => api.lanPlayStatus()),
    // 库新增/移除/改名/重定位/只索引开关都会改变服务端能否整理, 不能只在启动时拉一次。
    refreshCapabilities(api),
  ]);
  if (nextCaps) caps.value = nextCaps;
  info.value = nextInfo ?? info.value;
  config.value = nextConfig ?? config.value;
  lanPlay.value = nextLanPlay ?? lanPlay.value;
  // 重启后自动启动失败不能只留在设置页角落里; 首次刷新就把错误冒到可见位置。
  if (nextLanPlay?.error) error.value = `手机播放启动失败: ${nextLanPlay.error}`;
  translateOn.value = config.value?.settings.translate ?? false;
  saveImagesOn.value = config.value?.settings.saveImages !== false;
  suggestAliasesOn.value = config.value?.settings.suggestAliases !== false;
  scrapeConcurrencyInput.value = config.value?.settings.scrapeConcurrency ?? 3;
  crackedKeywordsInput.value = (config.value?.settings.crackedKeywords ?? []).join(", ");
  javdbCookieInput.value = "";
  libraries.value = nextLibraries ?? libraries.value;
  tasks.value = nextTasks ?? tasks.value;
  if (selectedId.value === null && libraries.value[0]) selectedId.value = libraries.value[0].id;
  // 下面三个都按 selectedId 取数, 所以只能等 media 库回来之后发; 但彼此之间可以并行。
  await Promise.all([
    step("读取条目", () => refreshItems()),
    step("读取未识别文件", () => refreshUnparsed()),
    step("读取待办", () => refreshTodo()),
  ]);
  syncDimensionFromSelected();
  // 选中项**不**按当前页裁剪: 用户在第 1 页全选, 翻到第 2 页接着选, 第 1 页那批必须还在
  // ——以前这里减一次, 于是"跨页全选"永远是空的。换库/换筛选才会清 (见 clearPicked)。
  // 详情 tab 还开着时把当前激活那条重新读一遍; 其它详情 tab 切回来时还会再刷新
  const activeKey = activeDetailKey.value;
  if (activeKey) {
    const fresh = await api.item(activeKey).catch(() => null);
    const state = detailStates.value[activeKey];
    if (state && fresh) {
      state.item = fresh;
      state.label = detailTabTitleFromItem(fresh);
    }
  }
}

/**
 * 待办页的数字, 分两批取。
 *
 * 便宜的一批(数行/数目录)先回来, 页面上立刻有"还有 258 个目录没认出来";
 * 贵的一批(整理要搬多少、nfo 落后多少)要读磁盘, 回来了再填 —— 首页不能为了
 * 一个可选数字在移动硬盘上卡半秒。
 */
async function refreshTodo(): Promise<void> {
  const seq = ++todoSeq;
  todoLoading.value = true;
  try {
    // 这一路只读未绑定文件旁边的 nfo(一两秒), 和下面的整理计划并行跑 —— 别让它排队。
    void api
      .todoRecover(selectedId.value ?? undefined)
      .then((data) => {
        if (seq === todoSeq) todoRecoverData.value = data;
      })
      .catch(() => {
        if (seq === todoSeq) todoRecoverData.value = null;
      });
    const counts = await api.todoCounts(selectedId.value ?? undefined);
    if (seq === todoSeq) todoCounts.value = counts;
  } catch {
    if (seq === todoSeq) todoCounts.value = null;
  }

  // 贵的那几行只回答"有没有活": 早退判据, 毫秒级。页签不在这时不算 —— 没人看着
  if (tab.value === "todo" && !todoFlagsRunning) {
    todoFlagsRunning = true;
    // 空目录要走目录树, 和上面两行并行发: 它慢也不拖累「可整理 / NFO」
    void api
      .todoCleanup(selectedId.value ?? undefined)
      .then((value) => {
        if (seq === todoSeq) todoCleanup.value = value;
      })
      .catch(() => {
        if (seq === todoSeq) todoCleanup.value = null;
      });
    try {
      const flags = await api.todoFlags(selectedId.value ?? undefined);
      if (seq === todoSeq) todoFlags.value = flags;
    } catch {
      // 问不出来就不显示 —— 待办页不能因为一个提示变红
      if (seq === todoSeq) todoFlags.value = null;
    } finally {
      todoFlagsRunning = false;
    }
  }
  if (seq === todoSeq) todoLoading.value = false;
}

interface TodoRow {
  key: string;
  step: string;
  label: string;
  desc: string;
  /** 数字与单位; 还没算出来时给空串, 界面显示「…」 */
  count: number | null;
  unit: string;
  /**
   * 贵的那几行只给"有没有活"。
   *
   * 计数必须遍历完 (2 万条目跑一次整理干跑 4.7 秒, 全是同步 syscall, 主进程陪着死);
   * 存在性只要找到第一个。准确数量在点进去的预览里。
   */
  flag?: KuraTodoFlag | null;
  tag: "只读" | "网络" | "写磁盘" | "";
  action: string;
  disabled: boolean;
  /** 建议先做的那一行(第一行有数字的) */
  next: boolean;
  go: () => void | Promise<void>;
}

/**
 * 待办清单 = 动作的天然顺序(认 → 刮 → 翻 → 整理 → NFO), 每行自带"还剩多少"。
 *
 * 以前这 8 个动作平铺在侧栏「更多操作」里, 没有顺序也没有数字 —— 人要自己想起
 * "哦还有一批没认出来的"。数字本来就在库里, 让它来排序就行。
 */
const todoRows = computed<TodoRow[]>(() => {
  const counts = todoCounts.value;
  if (!counts) return [];
  const flags = todoFlags.value;
  const video = isVideoMode.value;
  const rows: TodoRow[] = [];

  // 盘上的 nfo 能直接给出身份时, 这条比什么都优先: 点一下就把"未识别"和"待刮削"一起消掉。
  const recover = todoRecoverData.value;
  const recoverable = recover ? recover.shows + recover.movies + (recover.locals ?? 0) : 0;
  // 有未绑定文件就亮出这一行, 哪怕一条都恢复不了 —— 否则界面是空白,
  // 人分不清"盘上没有可用 nfo"和"这个功能坏了"。
  if (video && recover && (recoverable > 0 || recover.needsScan || recover.unbound > 0)) {
    rows.push({
      key: "nfo-recover",
      step: "00",
      label: "从 NFO 恢复",
      desc: recoverable
        ? "盘上的 nfo 带着 TMDB id —— 换电脑不用重新刮, 元数据直接读回来"
        : recover.needsScan
          ? "库里还没登记文件; 点一下会先扫一遍库, 再从 nfo 恢复"
          : `${recover.unbound} 个文件还没绑定, 但它们旁边没有带 TMDB id 的 nfo —— 只能走「找建议」`,
      // 还没扫过时数不出来, 显示「…」而不是 0 —— 0 会让人以为没得救
      count: recoverable > 0 ? recoverable : null,
      unit: "条",
      // 只读盘上的 nfo + 只改库, 不联网也不动视频文件
      tag: "只读",
      action: recoverable > 0 || recover.needsScan ? "恢复" : "再看看",
      disabled: false,
      next: false,
      go: recoverNfo,
    });
  }

  rows.push({
    key: "unparsed",
    step: "01",
    label: "未识别",
    desc: video
      ? "认不出片名就搜不了 TMDB; 可以整目录绑一部, 也可以手动加入"
      : "文件名里没有番号就找不到来源; 改文件名后重扫即可",
    count: video ? counts.unparsedDirs : counts.unparsedFiles,
    unit: video ? "个目录" : "个文件",
    tag: "只读",
    action: video ? "去认片名" : "去看看",
    disabled: false,
    next: false,
    go: () => {
      openView("unparsed");
    },
  });

  rows.push({
    key: "scrape",
    step: "02",
    label: "待刮削",
    desc: "缺元数据或缺简介; 刮完顺手把海报存进缓存",
    count: counts.pendingScrape,
    unit: "条",
    tag: "网络",
    action: "刮削",
    disabled: false,
    next: false,
    go: doScrape,
  });

  const translateReady = info.value?.translate === true;
  rows.push({
    key: "translate",
    step: "03",
    label: "待翻译",
    desc: translateReady ? "只翻库里已有的日文, 不重新刮削" : "先在设置里填 LLM 与 key, 打开翻译开关",
    count: translateReady ? counts.pendingTranslate : null,
    unit: translateReady ? "条" : "未配置",
    tag: translateReady ? "网络" : "",
    action: translateReady ? "翻译" : "去设置",
    disabled: false,
    next: false,
    go: translateReady ? translateAll : () => { tab.value = "settings"; },
  });

  if (counts.organizeLibraries > 0) {
    rows.push({
      key: "organize",
      step: "04",
      label: "可整理",
      desc: "会移动文件、复制图片; 先看清单再确认",
      count: null,
      unit: "",
      flag: flags?.organize ?? null,
      tag: "写磁盘",
      action: "打开预览",
      disabled: false,
      next: false,
      go: openPlan,
    });

    rows.push({
      key: "nfo",
      step: "05",
      label: "NFO 待回写",
      desc: "Emby / Jellyfin 读的是 .nfo, 库里的改动它还没看到",
      count: null,
      unit: "",
      flag: flags?.nfo ?? null,
      tag: "写磁盘",
      action: "同步",
      disabled: false,
      next: false,
      go: () => writeNfoFiles(),
    });
  }

  rows.push({
    key: "cleanup",
    step: String(rows.length + 1).padStart(2, "0"),
    label: "空目录",
    desc: "把片子搬走之后剩下的旧目录; 只删空的, 列清单后确认",
    // 只回答"有没有", 且带预算: 目录树是唯一没法用 SQL 回答的东西
    count: null,
    unit: "",
    flag: todoCleanup.value === null ? "unknown" : todoCleanup.value ? "todo" : "clear",
    tag: "写磁盘",
    action: "清理",
    disabled: false,
    next: false,
    go: cleanupDirs,
  });

  // 第一行"确实有活且能做"的 = 建议先做。有数字的看数字, 只给三态行的看 flag
  const first = rows.find((row) => !row.disabled && ((row.count !== null && row.count > 0) || row.flag === "todo"));
  if (first) first.next = true;
  return rows;
});

/** 命令面板里的动作表: 原来收在「更多操作」里的 8 个, 加上跳转。 */
interface PaletteAction {
  id: string;
  title: string;
  hint: string;
  disabled: boolean;
  run: () => void | Promise<void>;
}

const paletteActions = computed<PaletteAction[]>(() => {
  const hasLibrary = Boolean(selected.value);
  const noOrganize = selected.value?.organizeEnabled === false;
  return [
    { id: "scan", title: "扫描", hint: hasLibrary ? `只扫「${selected.value?.name}」` : "按顺序扫全部库", disabled: !hasLibrary, run: doScan },
    { id: "force-scan", title: "强制扫描", hint: "跳过「一次移除过多」的安全阀; 盘没挂全时别用", disabled: !hasLibrary, run: forceScan },
    { id: "scrape", title: "刮削待处理", hint: `当前 ${todoCounts.value?.pendingScrape ?? 0} 条`, disabled: false, run: doScrape },
    {
      id: "translate",
      title: "翻译待处理",
      hint: info.value?.translate ? `当前 ${info.value.pendingTranslation} 条` : "先在设置里配置 LLM",
      disabled: false,
      run: translateAll,
    },
    { id: "retype", title: "修正内容类型", hint: "按当前解析器重新判定, 先列清单", disabled: false, run: retypeDetect },
    { id: "nfo", title: "同步 NFO", hint: "先列清单, 确认后才写", disabled: !hasLibrary, run: () => writeNfoFiles() },
    { id: "cleanup", title: "清理空目录", hint: "先列清单, 确认后才删", disabled: !hasLibrary, run: cleanupDirs },
    {
      id: "nfo-recover",
      title: "从 NFO 恢复",
      hint: "换电脑/换盘: 按盘上 nfo 里的 TMDB id 建条目并绑文件, 不联网",
      disabled: selected.value?.domain !== "video",
      run: recoverNfo,
    },
    {
      id: "relocate",
      title: "换库根目录",
      hint: "换了移动硬盘 / 目录改名; 只改索引路径, 不动视频",
      disabled: !hasLibrary,
      run: relocateLibrary,
    },
    {
      id: "repair-paths",
      title: "修复索引路径",
      hint: "文件被整理走了但索引还是旧路径; 改索引不动视频",
      disabled: libraries.value.length === 0,
      run: repairPaths,
    },
    { id: "plan", title: "整理预览", hint: noOrganize ? "该库设为只索引, 不会整理" : "先看清单再执行", disabled: !hasLibrary, run: openPlan },
    { id: "todo", title: "去待办", hint: "还差多少、下一步做什么", disabled: false, run: () => { tab.value = "todo"; } },
    { id: "unparsed", title: "去未识别", hint: "认不出的文件 / 目录", disabled: false, run: () => openView("unparsed") },
    { id: "items", title: "去条目", hint: "整个库的列表", disabled: false, run: () => { tab.value = "items"; } },
    { id: "tasks", title: "去任务", hint: "做过什么、哪条失败", disabled: false, run: () => { tab.value = "tasks"; } },
    { id: "settings", title: "去设置", hint: "数据目录 / 来源 / LLM / 代理", disabled: false, run: () => { tab.value = "settings"; } },
  ];
});

const paletteHits = computed<PaletteAction[]>(() => filterPaletteActions(paletteActions.value, paletteQuery.value));

/**
 * 面板里的结果行: 条目命中排在动作前面, 两者合成一份可选列表, 上下键 / Enter 走同一套索引。
 * 分两个数组是为了模板里能分区渲染 (带「条目」/「动作」小标题) 又不丢统一索引。
 */
interface PaletteItemRow {
  kind: "item";
  id: string;
  item: KuraItem;
  disabled: false;
}
interface PaletteActionRow {
  kind: "action";
  id: string;
  action: PaletteAction;
  disabled: boolean;
}
type PaletteRow = PaletteItemRow | PaletteActionRow;

const paletteItemRows = computed<PaletteItemRow[]>(() =>
  paletteItemHits.value.map(
    (item): PaletteItemRow => ({ kind: "item", id: `item:${item.key}`, item, disabled: false }),
  ),
);
const paletteActionRows = computed<PaletteActionRow[]>(() =>
  paletteHits.value.map(
    (action): PaletteActionRow => ({ kind: "action", id: `action:${action.id}`, action, disabled: action.disabled }),
  ),
);
const paletteRows = computed<PaletteRow[]>(() => [...paletteItemRows.value, ...paletteActionRows.value]);
/** 禁用动作不进索引: 上下键跳过它们, Enter 也不会选中它们。 */
const paletteSelectable = computed<PaletteRow[]>(() => paletteRows.value.filter((row) => !row.disabled));
const paletteActiveId = computed<string | null>(() => paletteSelectable.value[paletteIndex.value]?.id ?? null);
const paletteEmptyMessage = computed<string | null>(() =>
  paletteEmptyText(paletteQuery.value, paletteRows.value.length, paletteItemLoading.value),
);

/** 关面板 / 重新打开 / 改词都要把在途搜索作废, 免得旧结果写到新状态里。 */
function cancelPaletteSearch(): void {
  if (paletteSearchTimer !== null) {
    window.clearTimeout(paletteSearchTimer);
    paletteSearchTimer = null;
  }
  paletteSearchSeq++;
  paletteItemHits.value = [];
  paletteItemLoading.value = false;
}

function openPalette(): void {
  cancelPaletteSearch();
  paletteOpen.value = true;
  paletteQuery.value = "";
  paletteIndex.value = 0;
  void nextTick(() => paletteInput.value?.focus());
}

function closePalette(): void {
  paletteOpen.value = false;
  cancelPaletteSearch();
}

/** 搜条目: 走 KuraApi 的条目列表接口 (桌面 ipc / 网页 http 同一份)。 */
async function searchPaletteItems(query: string, seq: number): Promise<void> {
  try {
    // 跟条目页同一口径: 只看当前选中的库; 没选库时搜全库
    const result = await api.items({ q: query, limit: PALETTE_SEARCH_LIMIT, libraryId: selectedId.value ?? undefined });
    if (seq !== paletteSearchSeq || !paletteOpen.value) return;
    paletteItemHits.value = result.items;
  } catch {
    // 搜库失败只当没命中: 动作列表照常可用, 不弹错打断输入
    if (seq !== paletteSearchSeq) return;
    paletteItemHits.value = [];
  } finally {
    if (seq === paletteSearchSeq) paletteItemLoading.value = false;
  }
}

watch(paletteQuery, (value) => {
  paletteIndex.value = 0;
  if (paletteSearchTimer !== null) {
    window.clearTimeout(paletteSearchTimer);
    paletteSearchTimer = null;
  }
  const query = value.trim();
  const seq = ++paletteSearchSeq;
  paletteItemHits.value = [];
  if (!paletteOpen.value || !query) {
    paletteItemLoading.value = false;
    return;
  }
  paletteItemLoading.value = true;
  paletteSearchTimer = window.setTimeout(() => {
    paletteSearchTimer = null;
    void searchPaletteItems(query, seq);
  }, PALETTE_SEARCH_DEBOUNCE_MS);
});

async function runPaletteEntry(row: PaletteRow | undefined): Promise<void> {
  if (!row || row.disabled) return;
  closePalette();
  if (row.kind === "item") {
    await openDetail(row.item);
    return;
  }
  await row.action.run();
}

function onKeydown(event: KeyboardEvent): void {
  if (event.key === "F12") {
    event.preventDefault();
    void api.toggleDevTools();
    return;
  }
  if (event.key === "Escape") {
    if (sideOpen.value) {
      sideOpen.value = false;
      event.preventDefault();
      return;
    }
    if (tabMenu.value) {
      closeTabMenu();
      event.preventDefault();
      return;
    }
    moreOpen.value = false;
    if (paletteOpen.value) {
      closePalette();
      return;
    }
    // 大图 / 绑定 / 手动加入 / NFO 弹层自己处理 Esc: 不能顺手把整页详情也关了
    if (zoom.value || bindDialog.value || localDialog.value || nfoDialog.value?.open) return;
    if (isDetailTab.value) {
      event.preventDefault();
      backToItems();
      return;
    }
  }
  if ((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === "k") {
    event.preventDefault();
    openPalette();
    return;
  }
  if (!paletteOpen.value) return;
  if (event.key === "Escape") {
    closePalette();
    return;
  }
  const selectable = paletteSelectable.value;
  if (event.key === "ArrowDown") {
    event.preventDefault();
    paletteIndex.value = stepPaletteIndex(paletteIndex.value, 1, selectable.length);
  } else if (event.key === "ArrowUp") {
    event.preventDefault();
    paletteIndex.value = stepPaletteIndex(paletteIndex.value, -1, selectable.length);
  } else if (event.key === "Enter") {
    event.preventDefault();
    void runPaletteEntry(selectable[paletteIndex.value]);
  }
}

/** 任务页随时反映库里的状态: 切过去就读一次, 别等刷新整页。 */
async function refreshTasks(): Promise<void> {
  tasks.value = (await api.tasks(20)) ?? tasks.value;
}

/**
 * 任务页轮询。
 *
 * 任务在**主进程里同步跑**, 库里的 processed 由 runTask 每 500ms 对齐一次;
 * 渲染进程除了收到几条专门的进度事件(刮削/翻译/NFO)之外, 对其它任务一无所知。
 * 没有守护进程, 也就没有"任务完成时推一条事件"的通路 —— 所以界面上停在任务页时
 * 自己读库, 有任务在跑就勤一点(0.7s), 只是看看历史就慢一点(3s)。
 */
let tasksPollTimer: number | null = null;

function stopTasksPolling(): void {
  if (tasksPollTimer !== null) {
    window.clearTimeout(tasksPollTimer);
    tasksPollTimer = null;
  }
}

/** 排下一次轮询: 有任务在跑就勤, 只是看历史就懒。离开任务页立刻停。 */
function scheduleTasksPoll(delay: number): void {
  stopTasksPolling();
  if (tab.value !== "tasks") return;
  tasksPollTimer = window.setTimeout(() => {
    if (tab.value !== "tasks") return;
    void refreshTasks().finally(() => {
      const busy = tasks.value.some((task) => task.status === "running" || task.status === "queued");
      scheduleTasksPoll(busy ? 700 : 3000);
    });
  }, delay);
}

watch(tab, (value) => {
  if (value === "tasks") {
    void refreshTasks();
    scheduleTasksPoll(700);
  } else {
    stopTasksPolling();
  }
});

async function refreshUnparsed(): Promise<void> {
  const result = await api.unparsedFiles({
    libraryId: selectedId.value ?? undefined,
    limit: unparsedPageSize,
    offset: unparsedPage.value * unparsedPageSize,
  });
  unparsedFiles.value = result.files;
  unparsedCount.value = result.total;

  // 影视库的"未识别"是树: 目录 + 目录下的文件
  if (isVideoMode.value) {
    const result = await api
      .unrecognizedDirs(selectedId.value ?? undefined, 500)
      .catch(() => ({ dirs: [] as KuraUnrecognizedDir[] }));
    unrecognizedDirs.value = result.dirs;
  } else {
    unrecognizedDirs.value = [];
  }
}

/** 树的筛选与计数 (全在前端算: 目录数最多几百, 不值得来回打 IPC)。 */
const treeNodes = computed(() => {
  const query = treeQuery.value.trim().toLowerCase();
  return unrecognizedDirs.value.filter((node) => {
    if (bindKind.value && node.kind !== bindKind.value) return false;
    if (!query) return true;
    return (
      node.name.toLowerCase().includes(query) ||
      node.dir.toLowerCase().includes(query) ||
      node.files.some((file) => file.name.toLowerCase().includes(query))
    );
  });
});

const treeStats = computed(() => {
  const nodes = unrecognizedDirs.value;
  return {
    dirs: nodes.length,
    files: nodes.reduce((sum, node) => sum + node.files.length, 0),
    tv: nodes.filter((node) => node.kind === "tv").length,
    movie: nodes.filter((node) => node.kind !== "tv").length,
  };
});

/**
 * 小目录默认展开; 一百多个文件的那种默认折起来, 否则滚到天边。
 *
 * 先判 `hasOwn` 再取值: 直接 `map[dir] ?? 默认` 会被原型上的同名键
 * (`constructor`、`toString` …) 骗成 true, 而且"有没有被点过"和"点成了什么"本来就该分开看。
 */
function isExpanded(node: KuraUnrecognizedDir): boolean {
  if (Object.hasOwn(expandedDirs.value, node.dir)) return expandedDirs.value[node.dir] === true;
  return node.files.length <= 10;
}

function toggleDir(node: KuraUnrecognizedDir): void {
  expandedDirs.value = { ...expandedDirs.value, [node.dir]: !isExpanded(node) };
}

/**
 * 勾选的目录 → 真正能绑的建议。
 *
 * 剧的建议挂在目录上, 电影的建议挂在**文件**上 —— 勾一个装 12 部电影的目录,
 * 意味着这 12 条文件级建议都算选中。
 */
const pickedSuggestions = computed(() => {
  const out: KuraBindingSuggestion[] = [];
  for (const dir of suggestPicked.value) {
    const own = suggestions.value[dir];
    if (own?.hit) {
      out.push(own);
      continue;
    }
    for (const [key, entry] of Object.entries(suggestions.value)) {
      if (!entry.hit) continue;
      if (key === dir || key.startsWith(`${dir}\\`) || key.startsWith(`${dir}/`)) out.push(entry);
    }
  }
  return out;
});

/**
 * 勾选的目录**实际会搜索多少个候选**。
 *
 * 勾谁搜谁, 不往下钻: 子目录是独立的一行, 没勾就不该被带进来(用户实测反馈:
 * 勾了 `E:\视频\movie` 结果子目录的候选也被搜了)。数与后端 `inChecked` 同一套规则。
 */
const checkedCandidateCount = computed(() => {
  const checked = suggestPicked.value;
  if (checked.length === 0) return 0;
  let total = 0;
  for (const node of unrecognizedDirs.value) {
    if (!checked.includes(node.dir)) continue;
    // 剧: 整个目录一条候选; 其余: 每个文件一条
    total += node.kind === "tv" ? 1 : node.files.length;
  }
  return total;
});

/** 一个目录下有多少条文件级建议 (电影候选是按文件给建议的)。 */
function fileHitCount(node: KuraUnrecognizedDir): number {
  return node.files.filter((file) => suggestions.value[file.path]?.hit).length;
}

/** 建议的 key 是目录(tv) 或文件(movie); 勾选状态统一记在目录上。 */
function dirOfKey(key: string): string {
  if (unrecognizedDirs.value.some((node) => node.dir === key)) return key;
  const parent = unrecognizedDirs.value.find((node) => node.files.some((file) => file.path === key));
  return parent?.dir ?? key;
}

/** 全选/清空当前筛选出来的目录。 */
function toggleSelectAll(): void {
  const visible = treeNodes.value.map((node) => node.dir);
  const allPicked = visible.every((dir) => suggestPicked.value.includes(dir));
  suggestPicked.value = allPicked
    ? suggestPicked.value.filter((dir) => !visible.includes(dir))
    : [...new Set([...suggestPicked.value, ...visible])];
}

/** 树节点 → 绑定对话框认识的候选形状 (整目录)。 */
function dirCandidate(node: KuraUnrecognizedDir): KuraBindableDir {
  return {
    dir: node.dir,
    name: node.name,
    files: node.files.length,
    parsed: node.parsed,
    seasons: node.seasons,
    kind: node.kind,
    paths: node.files.map((file) => file.path),
  };
}

/** 树节点 → 候选形状 (只这一个文件)。 */
function fileCandidate(file: KuraUnrecognizedFile): KuraBindableDir {
  return {
    dir: file.path,
    name: file.name,
    files: 1,
    parsed: file.episode === null ? 0 : 1,
    seasons: file.season === null ? [] : [file.season],
    kind: "movie",
    paths: [file.path],
  };
}

function episodeLabel(episode: number): string {
  return `E${String(episode).padStart(2, "0")}`;
}

/** 打开/刷新详情时顺带读集列表 (只有影视条目有)。结果写回该 key 自己的详情状态。 */
async function loadEpisodes(key: string, domain: string | undefined, seq?: number): Promise<void> {
  const state = detailStates.value[key];
  if (!state) return;
  if (seq !== undefined && state.loadSeq !== seq) return;
  if (!domain || domain === "av") {
    state.episodeView = null;
    state.itemDirs = [];
    return;
  }
  try {
    const view = await api.itemEpisodes(key);
    // 同一部剧可能来自多个目录(仁医 / 仁医2), 各自可能是不同季
    const dirs = await api.itemDirs(key).catch(() => ({ dirs: [] }));
    const current = detailStates.value[key];
    if (current !== state || (seq !== undefined && current.loadSeq !== seq)) return;
    current.episodeView = view;
    current.itemDirs = dirs.dirs.filter((dir) => dir.files > 1 || dir.season !== null);
  } catch {
    const current = detailStates.value[key];
    if (current === state && (seq === undefined || current.loadSeq === seq)) current.episodeView = null;
  }
}

/**
 * 按"整部剧的绝对集号"把文件摊到各季。
 *
 * 国内合集包常是 `001集 … 165集` 跨季连续编号, 文件名里没有季号 ——
 * 全落在第 1 季, 于是集号与声明的第 1 季对不上。
 */
async function spreadSeasons(): Promise<void> {
  const key = activeDetailKey.value;
  const domain = activeDetailState.value?.item?.domain;
  if (!key || !domain) return;
  try {
    const result = await api.spreadSeasons(key);
    note.value = `已按播出顺序摊到各季: ${result.mapped} 个文件 (${result.from} → ${result.to})${
      result.unmapped > 0 ? ` · ${result.unmapped} 个文件超出声明的 ${result.declared} 集` : ""
    }`;
    await loadEpisodes(key, domain);
  } catch (err) {
    errors.value.push(`摊到各季: ${err instanceof Error ? err.message : String(err)}`);
  }
}

/** 把某个来源目录整体改成第 N 季。 */
async function applyDirSeason(dir: string): Promise<void> {
  const key = activeDetailKey.value;
  const state = activeDetailState.value;
  const domain = state?.item?.domain;
  if (selectedId.value === null || !key || !state || !domain) return;
  const season = Number(numberDraft(state.seasonDraft[dir]));
  if (!Number.isInteger(season) || season < 0) {
    errors.value.push("季号要填非负整数");
    return;
  }
  try {
    const result = await api.setDirSeason(selectedId.value, dir, season, key);
    note.value = `「${dir.split(/[\\/]/).pop()}」已改为第 ${result.season} 季: ${result.files} 个文件`;
    state.seasonDraft[dir] = "";
    await loadEpisodes(key, domain);
    await refreshTasks().catch(() => undefined);
  } catch (err) {
    errors.value.push(`改季: ${err instanceof Error ? err.message : String(err)}`);
  }
}

/**
 * 批量找建议: 把"待绑定目录"逐个拿去搜 TMDB, 给出建议并默认勾上高把握的。
 * 只是把搜索这一步自动化 —— 绑哪个仍然要人看一眼。
 */
async function findSuggestions(): Promise<void> {
  if (selectedId.value === null) return;
  // 不单独做按钮 —— 它就是找建议的一部分。要不要真的补别名由**设置**决定
  // (设置页「找建议时用 AI 补别名」), 主进程判断, 这里只表达"我想要"。
  suggestBusy.value = true;
  suggestProgress.value = { index: 0, total: 0, dir: "准备中" };
  runningLabel.value = `找绑定建议 · ${selected.value?.name ?? ""}`;
  try {
    // 勾了目录就只搜勾选的: 全库几十个目录一次搜要一两分钟, 而人往往只想处理刚整理完的那几个
    const scope = suggestPicked.value.length > 0 ? plainArray(suggestPicked.value) : undefined;
    // 没勾选时按当前筛选的那一类搜: 电影候选几百个, 一起搜会卡很久且大多没结果
    const result = await api.tmdbSuggest(selectedId.value, bindKind.value || undefined, scope);
    if (result.error) {
      errors.value.push(result.error);
      return;
    }
    suggestions.value = Object.fromEntries(result.suggestions.map((item) => [item.dir, item]));
    // 没勾选的场景保持老习惯: 默认勾上"片名与年份都对上"的, 一次绑一批。
    // 勾了目录的场景**不覆盖**人的选择 —— 那是搜索范围, 不是搜索结果。
    if (!scope) {
      suggestPicked.value = [
        ...new Set(
          result.suggestions
            .filter((item) => item.confidence === "high" && item.hit)
            .map((item) => dirOfKey(item.dir)),
        ),
      ];
    }
    const total = result.suggestions.length;
    const hit = result.suggestions.filter((item) => item.hit).length;
    const viaAlias = result.suggestions.filter((item) => item.viaAlias).length;
    const aliasNote = viaAlias > 0 ? `，其中 ${viaAlias} 条是 AI 按别名找到的` : "";
    note.value = result.cancelled
      ? `已停止 · 完成 ${total} 个候选 (${hit} 个有建议)`
      : `找到 ${hit}/${total} 个建议${aliasNote}${scope ? ` (范围: 勾选的 ${scope.length} 个目录)` : ""} · 确认后一次绑完`;
    // 任务记录了这次搜索, 任务页能看到进度与结果
    void refreshTasks();
  } catch (err) {
    errors.value.push(`批量找建议: ${err instanceof Error ? err.message : String(err)}`);
  } finally {
    suggestBusy.value = false;
    suggestProgress.value = null;
    runningLabel.value = "";
  }
}

function toggleSuggest(dir: string): void {
  suggestPicked.value = suggestPicked.value.includes(dir)
    ? suggestPicked.value.filter((item) => item !== dir)
    : [...suggestPicked.value, dir];
}

/** 把勾选的建议一次绑完(逐个绑 + 顺手刮)。 */
async function bindPicked(): Promise<void> {
  if (selectedId.value === null || suggestPicked.value.length === 0) return;
  const items = pickedSuggestions.value.map((item) => ({
    dir: item.dir,
    key: item.hit!.key,
    paths: plainArray(item.paths),
  }));
  if (items.length === 0) return;

  suggestBusy.value = true;
  runningLabel.value = `绑定并刮削 · ${items.length} 条`;
  bindProgress.value = { index: 0, total: items.length, dir: "准备中" };
  try {
    const { results } = await api.bindMany(selectedId.value, items);
    const ok = results.filter((item) => item.ok);
    const failed = results.filter((item) => !item.ok);
    const episodes = ok.reduce((sum, item) => sum + (item.declared ?? 0), 0);
    const missing = ok.reduce((sum, item) => sum + (item.missing ?? 0), 0);
    note.value = `已绑定 ${ok.length} 个${failed.length > 0 ? `, 失败 ${failed.length} 个` : ""} · 声明 ${episodes} 集 · 缺 ${missing} 集`;
    if (failed.length > 0) {
      errors.value.push(...failed.map((item) => `${item.dir.split(/[\\/]/).pop()}: ${item.error ?? "未知原因"}`));
    }
    suggestions.value = {};
    suggestPicked.value = [];
    // 任务页要能看到这一批(绑了哪些、哪几个失败)
    void refreshTasks();
    await refreshAll();
  } catch (err) {
    errors.value.push(`绑定: ${err instanceof Error ? err.message : String(err)}`);
  } finally {
    suggestBusy.value = false;
    bindProgress.value = null;
    runningLabel.value = "";
  }
}

/** 已绑定的影视条目: 换一个 TMDB 身份。 */
function openRebindDialog(): void {
  const item = activeDetailState.value?.item;
  if (!item || item.domain === "av") return;
  bindDialog.value = {
    dir: null,
    kind: item.domain === "tv" ? "tv" : "movie",
    // 预填当前标题, 名字不对就自己改 —— 大多数改绑都是"搜错了一部同名的"
    query: item.title ?? "",
    hits: [],
    busy: false,
    mode: "rebind",
    rebindKey: item.key,
    label: `${item.title ?? item.key}`,
    season: "",
  };
}

/**
 * 修索引里那些"文件已经整理走了、path 还是旧的"行。
 *
 * 主进程会先干跑再弹确认, 确认才改索引; 视频文件一个都不动。
 */
async function repairPaths(): Promise<void> {
  moreOpen.value = false;
  try {
    const result = await api.repairPaths(selectedId.value ?? undefined);
    if (result.repaired.length === 0 && result.missing.length === 0) {
      note.value = "索引和磁盘一致，没有要修的路径";
      return;
    }
    note.value = result.applied
      ? `已修 ${result.repaired.length} 条旧路径${result.missing.length ? ` · ${result.missing.length} 条文件真的不在了` : ""}`
      : `有 ${result.repaired.length} 条旧路径没修（已取消）`;
    await refreshAll();
  } catch (err) {
    errors.value.push(`修复路径: ${err instanceof Error ? err.message : String(err)}`);
  }
}

/**
 * 从盘上的 nfo 恢复影视库（换电脑 / 换盘的第一件事）。
 *
 * 盘上每个剧目录都有 `tvshow.nfo`、每部电影旁边都有 `<片名>.nfo`，里面带着
 * `<uniqueid type="tmdb">` —— 身份就在文件里，不用联网重新找。主进程干跑后弹确认。
 */
async function recoverNfo(): Promise<void> {
  const library = selected.value;
  if (!library || library.domain !== "video") {
    note.value = "只有影视库能从 nfo 恢复";
    return;
  }
  try {
    const result = await api.recoverNfo(library.id, true);
    if (!result.confirmed) {
      note.value = result.files
        ? `已取消：能恢复 ${result.shows} 个剧 + ${result.movies} 部电影`
        : "盘上没有带 TMDB id 的 nfo，没什么可恢复的";
      return;
    }
    await refreshAll();
    const episodes = result.done.reduce((sum, entry) => sum + entry.episodes, 0);
    const locals = result.done.filter((entry) => entry.local).length;
    note.value =
      `从 nfo 恢复了 ${result.shows} 个剧 + ${result.movies} 部电影 · ` +
      `绑定 ${result.files} 个文件${episodes ? ` · 补回 ${episodes} 集名` : ""}` +
      (locals ? ` · 其中 ${locals} 个按标题加成本地条目` : "") +
      (result.noTmdbId.length ? ` · ${result.noTmdbId.length} 个 nfo 连标题都没有` : "");
  } catch (err) {
    errors.value.push(`从 nfo 恢复: ${err instanceof Error ? err.message : String(err)}`);
  }
}

/**
 * 换库根目录: 移动硬盘换了盘符、或者目录改了名。
 *
 * 只改索引路径的前缀, 一个视频文件都不动 —— 这样"文件↔条目"的绑定、刮削结果、
 * 季集关系全都保住, 不用重新扫描 + 重新找建议。主进程会先干跑再弹确认。
 */
async function relocateLibrary(): Promise<void> {
  moreOpen.value = false;
  const library = selected.value;
  if (!library) return;
  // 浏览器不能弹系统目录选择框: 先走 /api/fs/list 选新目录, 再走干跑 → 确认 → apply
  if (api.transport === "http") {
    pathPicker.value = {
      mode: "relocate",
      libraryId: library.id,
      title: `把「${library.name}」搬到哪个目录`,
      initialPath: library.root,
    };
    return;
  }
  await relocateLibraryTo(library);
}

async function relocateLibraryTo(library: KuraLibrary, root?: string): Promise<void> {
  try {
    const result = await api.relocateLibrary(library.id, root);
    if (result.cancelled) return;
    if (!result.applied) {
      note.value = result.moved
        ? `已取消, 「${library.name}」还指着 ${result.from}`
        : `「${library.name}」的索引里没有文件, 没什么可搬的`;
      return;
    }
    await refreshAll();
    note.value = `「${result.library}」已搬到 ${result.to}，改了 ${result.moved} 条索引路径${
      result.missing ? ` · ${result.missing} 条在新位置找不到文件` : ""
    }`;
  } catch (err) {
    errors.value.push(`换库根目录: ${err instanceof Error ? err.message : String(err)}`);
  }
}

/**
 * 合并条目: 同一部片被拆成两个条目时(一个 tmdb 身份 + 一个手动加的 local),
 * 各自占一个文件, 整理时互相判"目标已存在", 谁都搬不动。
 *
 * 只做电影 —— 剧集合并要重排季集, 那边有自己的坑, 不做。
 */
async function mergeCurrent(): Promise<void> {
  const item = activeDetailState.value?.item;
  if (!item) return;
  const from = item.key;
  const into = window.prompt(
    `把「${item.title ?? from}」并到哪个条目?\n\n填目标身份, 比如 tmdb:movie:422153`,
    from.startsWith("local:") ? "" : "",
  );
  if (!into || !into.trim()) return;
  try {
    const result = await api.mergeItem(from, into.trim());
    // 被合并的条目已经删了: 把它的详情 tab 连同状态一起关掉, 别留死 tab
    closeDetailTab(from);
    if (detailStates.value[result.into]) void refreshDetailTab(result.into);
    await refreshAll();
    note.value = `已合并: ${result.moved} 个文件并到 ${result.into}，原条目已删除。跑一次整理就能把这块碟和正片放到一起`;
  } catch (err) {
    errors.value.push(`合并: ${err instanceof Error ? err.message : String(err)}`);
  }
}

/**
 * 解绑: 退回未识别, 之后可以在未识别页重新选。
 *
 * 只清**这个条目**名下的文件 —— 同目录里别的条目不动。以前按目录清, 一个目录里绑了
 * 四部片时解绑一部会把四部一起退回未识别 (见 tasks/bind.ts 的注释)。
 */
async function unbindCurrent(): Promise<void> {
  const state = activeDetailState.value;
  const item = state?.item;
  if (!state || !item || item.domain === "av") return;
  const key = item.key;
  try {
    const result = await api.unbindItem(key);
    closeDetailTab(key);
    await refreshAll();
    note.value = `已解绑 ${key}: ${result.unbound} 个文件退回未识别，可以在「未识别」页重新绑`;
  } catch (err) {
    errors.value.push(`解绑: ${err instanceof Error ? err.message : String(err)}`);
  }
}

/** 读数字输入框: v-model 可能给 string 也可能给 number(number 输入框)。 */
function numberDraft(value: unknown): string {
  if (value === null || value === undefined) return "";
  return String(value).trim();
}

/** 打开绑定面板: 预填建议里的搜索词(已剥掉年份/发布标记), 没有就用候选名。 */
function openBindDialog(dir: KuraBindableDir): void {
  bindDialog.value = {
    dir,
    kind: dir.kind === "tv" ? "tv" : "movie",
    query: suggestions.value[dir.dir]?.query || dir.name,
    hits: [],
    busy: false,
    season: "",
  };
}

/**
 * 手动加入: 预填一个能看的标题。
 *
 * 下载器给的目录名常带一串数字前缀 (`115406106794717-黑熊精新歌…`), 那是它的内部 id,
 * 不该当条目标题 —— 去掉之后填进输入框, 人还能自己改。
 */
function openLocalDialog(dir: KuraBindableDir): void {
  localDialog.value = {
    dir,
    title: dir.name.replace(/^\d{5,}[-_ ]+/, "").trim() || dir.name,
    type: dir.kind === "tv" ? "tv" : "movie",
    busy: false,
  };
}

async function bindLocalDir(): Promise<void> {
  const dialog = localDialog.value;
  if (!dialog || selectedId.value === null) return;
  dialog.busy = true;
  try {
    const result = await api.bindLocalDir(
      selectedId.value,
      dialog.dir.dir,
      plainArray(dialog.dir.paths),
      dialog.title.trim(),
      dialog.type,
    );
    localDialog.value = null;
    await refreshAll();
    note.value = `已手动加入「${result.title}」: ${result.bound} 个文件 · ${
      result.kind === "tv" ? "剧集" : "电影"
    } · 标为 UGC（不参与刮削, 整理也不会动它）`;
  } catch (err) {
    errors.value.push(`手动加入: ${err instanceof Error ? err.message : String(err)}`);
  } finally {
    dialog.busy = false;
  }
}

/** 绑定对话框: 先搜 TMDB, 再绑整个目录并顺手刮一次。 */
async function searchTmdb(): Promise<void> {
  const dialog = bindDialog.value;
  if (!dialog || dialog.query.trim().length === 0) return;
  dialog.busy = true;
  try {
    dialog.hits = await api.tmdbSearch(dialog.kind, dialog.query.trim());
  } catch (err) {
    errors.value.push(`搜索 TMDB: ${err instanceof Error ? err.message : String(err)}`);
    dialog.hits = [];
  } finally {
    dialog.busy = false;
  }
}

async function bindDir(hit: KuraTmdbHit): Promise<void> {
  const dialog = bindDialog.value;
  if (!dialog) return;

  // 改绑: 不新建条目, 把旧条目的文件转到新身份
  if (dialog.mode === "rebind" && dialog.rebindKey) {
    const oldKey = dialog.rebindKey;
    dialog.busy = true;
    try {
      const result = await api.rebindItem(oldKey, hit.key);
      bindDialog.value = null;
      const newKey = result.to || hit.key;
      const fresh = await api.item(newKey).catch(() => null);
      // 旧身份已经不存在: 详情 tab 从旧 key 换成新 key（位置不跳）; 拿不到新条目就关掉, 别留死 tab
      if (fresh) replaceDetailTab(oldKey, newKey, fresh);
      else closeDetailTab(oldKey);
      await refreshAll();
      if (fresh) await loadEpisodes(newKey, fresh.domain ?? dialog.kind);
      note.value = `已改绑到「${hit.title}」: ${result.moved} 个文件${
        result.scraped ? ` · 声明 ${result.scraped.declared} 集 · 缺 ${result.scraped.missing} 集` : ""
      }`;
    } catch (err) {
      errors.value.push(`改绑: ${err instanceof Error ? err.message : String(err)}`);
    } finally {
      dialog.busy = false;
    }
    return;
  }

  if (selectedId.value === null || !dialog.dir) return;
  const candidate = dialog.dir;
  dialog.busy = true;
  try {
    // paths 来自 Vue 的响应式对象, 直接传会抛 "An object could not be cloned"
    const seasonText = numberDraft(dialog.season);
    const season = seasonText === "" ? undefined : Number(seasonText);
    const result = await api.bindDir(
      selectedId.value,
      candidate.dir,
      hit.key,
      plainArray(candidate.paths),
      season,
    );
    const scraped = (result as { scraped?: { declared: number; bound: number; missing: number } | null }).scraped;
    note.value = scraped
      ? `已绑定「${hit.title}」: ${result.bound} 个文件 · ${result.episodes} 集 · 缺 ${scraped.missing} 集${
          result.stillUnparsed.length > 0 ? ` · ${result.stillUnparsed.length} 个文件还缺集号` : ""
        }`
      : `已绑定「${hit.title}」: ${result.bound} 个文件 · ${result.episodes} 集`;
    bindDialog.value = null;
    await refreshAll();
  } catch (err) {
    errors.value.push(`绑定: ${err instanceof Error ? err.message : String(err)}`);
  } finally {
    dialog.busy = false;
  }
}

/** 清掉只剩海报/nfo 的空壳目录: 先干跑列清单, 再确认。 */
async function cleanupDirs(): Promise<void> {
  if (selectedId.value === null) return;
  const preview = await run("清理空目录", () => api.cleanupLibrary(selectedId.value!, false));
  if (!preview) return;
  if (preview.removedDirs.length === 0) {
    note.value = "没有需要清理的目录（剩下的都有影片或你自己的文件）";
    return;
  }
  const listing = preview.removedDirs
    .slice(0, 12)
    .map((dir) => dir.split(/[\\/]/).slice(-2).join("/"))
    .join("、");
  const more = preview.removedDirs.length > 12 ? ` 等 ${preview.removedDirs.length} 个` : "";
  if (!window.confirm(`删除 ${preview.removedDirs.length} 个空壳目录（${preview.removedFiles.length} 个文件）？\n\n${listing}${more}\n\n只删「没有影片、只剩海报与 nfo」的目录。`)) {
    return;
  }
  const done = await run("清理空目录", () => api.cleanupLibrary(selectedId.value!, true));
  if (done) {
    note.value = `已清理 ${done.removedDirs.length} 个目录、${done.removedFiles.length} 个文件${
      done.kept.length ? ` · ${done.kept.length} 个目录里还有你的文件, 留着` : ""
    }`;
    await refreshAll();
  }
}

async function rescrapeShow(): Promise<void> {
  const key = activeDetailKey.value;
  const state = activeDetailState.value;
  const domain = state?.item?.domain;
  if (!key || !state || !domain || domain === "av") return;
  // 反馈就放在按钮旁边: 顶部那条 note 在长页面里看不见, 人会以为"点了没反应"
  state.rescraping = true;
  state.scrapedNote = "";
  try {
    const report = await api.scrapeShow(key);
    const current = detailStates.value[key];
    if (!current) return;
    current.scrapedNote = report.ok
      ? `已刮削 ${report.fields.length} 个字段 · ${report.declared} 集（盘上 ${report.bound}，缺 ${report.missing}）`
      : `刮削失败: ${report.error ?? "未知原因"}`;
    note.value = current.scrapedNote;
    await refreshAll();
    await loadEpisodes(key, detailStates.value[key]?.item?.domain ?? domain);
  } catch (err) {
    const message = `刮削失败: ${err instanceof Error ? err.message : String(err)}`;
    const current = detailStates.value[key];
    if (current) current.scrapedNote = message;
    errors.value.push(message);
  } finally {
    const current = detailStates.value[key];
    if (current) current.rescraping = false;
  }
}

async function goUnparsedPage(next: number): Promise<void> {
  const pages = Math.max(1, Math.ceil(unparsedCount.value / unparsedPageSize));
  unparsedPage.value = Math.min(Math.max(next, 0), pages - 1);
  await refreshUnparsed();
}

async function copyPath(path: string): Promise<void> {
  await navigator.clipboard.writeText(path);
  note.value = "路径已复制";
}

/**
 * 在资源管理器里定位。
 *
 * 文件不在盘上时要说出来: 索引比磁盘旧是常态(别的程序删过片), 而
 * `shell.showItemInFolder` 对不存在的路径既不做事也不报错 —— 表现就是"点了没反应"。
 */
async function reveal(path: string): Promise<void> {
  const result = await api.revealFile(path);
  if (result.ok) return;
  const name = path.slice(Math.max(path.lastIndexOf("/"), path.lastIndexOf("\\")) + 1);
  note.value = `文件不在盘上了: ${name} —— 索引还是旧的, 扫一遍库会清掉这一行`;
}

/** 详情页"打开位置"的候选文件夹在 DetailTabState.revealDirs 里（按 tab 分开存）。 */

/**
 * 详情里打开"这一部在磁盘上的位置"。
 *
 * 一个条目可能横跨多个目录(仁医 / 仁医2 是两个季), 这时**不能默默打开第一个** ——
 * 用户点的可能是第二季的文件。多个目录时先弹出清单让人选。
 */
async function revealItem(): Promise<void> {
  const key = activeDetailKey.value;
  const state = activeDetailState.value;
  if (!key || !state) return;
  const files = await api.itemFiles(key);
  if (files.length === 0) {
    note.value = `${key} 还没有登记到任何文件`;
    return;
  }
  const dirs = new Map<string, number>();
  for (const file of files) {
    const dir = file.path.slice(0, Math.max(file.path.lastIndexOf("/"), file.path.lastIndexOf("\\")));
    dirs.set(dir, (dirs.get(dir) ?? 0) + 1);
  }
  if (dirs.size === 1) {
    state.revealDirs = null;
    await reveal(files[0]!.path);
    return;
  }
  state.revealDirs = [...dirs.entries()].map(([dir, count]) => ({ dir, files: count }));
}

async function revealDir(dir: string): Promise<void> {
  if (activeDetailState.value) activeDetailState.value.revealDirs = null;
  await reveal(dir);
}

async function refreshItems(): Promise<void> {
  // 每次请求带一个序号: 刮削时进度会频繁触发刷新, 早发出的请求可能晚回来,
  // 用旧数据覆盖新数据 (页码突然只剩一页就是这么来的)。
  const seq = ++refreshSeq;
  listInFlight.value++;
  try {
    const result = await api.items({
      ...filters.value,
      // 侧栏选中哪个库, 列表就只看哪个库 —— 否则"共 3883 条"与"扫描只扫一个库"互相矛盾
      libraryId: selectedId.value ?? undefined,
      // filters 里的值是 string 宽类型, 这里收窄回 IPC 契约上的枚举
      state: filters.value.state as "unscraped" | "scraped" | "exhausted" | undefined,
      // 收藏是开关不是"字段=值", 所以单独一个 ref 而不是塞进 filters
      ...(tagFilters.value.length > 0 ? { tags: [...tagFilters.value] } : {}),
      ...(actorFilters.value.length > 0 ? { actors: [...actorFilters.value] } : {}),
      ...(onlyFavorites.value ? { favorite: true } : {}),
      ...(onlyMissing.value ? { missing: "poster" as const } : {}),
      ...(onlyCracked.value ? { cracked: true } : {}),
      sort: sort.value ? { ...sort.value } : undefined,
      limit: pageSize.value,
      offset: page.value * pageSize.value,
    });
    if (seq !== refreshSeq) return;

    firstLoad.value = false;
    items.value = result.items;
    itemTotal.value = result.total;
    pendingTotal.value = result.pending;
    exhaustedTotal.value = result.exhausted;
    favoritesTotal.value = result.favorites;
    missingTotal.value = result.missingPoster;
    crackedTotal.value = result.cracked;

    // 总数变少 (筛选、刮削后条目合并等) 时, 停在越界的页码上会看到空列表
    if (page.value > pageCount.value - 1) {
      page.value = pageCount.value - 1;
      pageInput.value = String(page.value + 1);
      if (items.value.length === 0) void refreshItems();
      return;
    }
    pageInput.value = String(page.value + 1);
  } finally {
    // 抛错也必须减回去, 否则翻页按钮永久禁用 —— 比卡顿更糟
    listInFlight.value--;
  }
}

async function jumpToPage(): Promise<void> {
  // 输入框还在焦点上时, 加载中按回车不该再排一个请求
  if (listBusy.value) return;
  const target = Number(pageInput.value);
  if (!Number.isFinite(target)) {
    pageInput.value = String(page.value + 1);
    return;
  }
  await goPage(Math.round(target) - 1);
}

/** 侧栏库名与路径重复时不显示路径 (库里叫"电影库", 路径尾巴也是它)。 */
function showRoot(library: KuraLibrary): boolean {
  const tail = library.root.replace(/[\\/]+$/, "").split(/[\\/]/).pop() ?? "";
  return tail.toLowerCase() !== library.name.toLowerCase();
}

/** 筛选条上的值展示: state 存的是英文枚举, 展示要给人看。 */
function filterText(key: SingleFilterKey, value: string): string {
  if (key !== "state") return value;
  return { unscraped: "未刮削", scraped: "已刮削", exhausted: "已达上限" }[value] ?? value;
}

/** 已选条件那一行: 每条都是「组名 + 值 + ✕」, 点一下就取消。 */
const filterChips = computed(() => {
  const chips: { id: string; key: string; text: string; remove: () => void }[] = [];
  for (const [key, value] of Object.entries(filters.value)) {
    if (!value) continue;
    chips.push({
      id: `single:${key}`,
      key: FILTER_LABEL[key as SingleFilterKey],
      text: key === "type" ? (TYPE_LABEL[value] ?? value) : filterText(key as SingleFilterKey, value),
      remove: () => void applyFilter(key as FilterKey, value),
    });
  }
  for (const tag of tagFilters.value) {
    chips.push({ id: `tag:${tag}`, key: "标签", text: tag, remove: () => void toggleFacet(tagFilters, tag) });
  }
  for (const actor of actorFilters.value) {
    chips.push({ id: `actor:${actor}`, key: "演员", text: actor, remove: () => void toggleFacet(actorFilters, actor) });
  }
  if (onlyFavorites.value) chips.push({ id: "fav", key: "标记", text: "★ 收藏", remove: () => void toggleFavoritesOnly() });
  if (onlyMissing.value) chips.push({ id: "missing", key: "标记", text: "缺封面", remove: () => void toggleMissingOnly() });
  if (onlyCracked.value) chips.push({ id: "cracked", key: "标记", text: "破解", remove: () => void toggleCrackedOnly() });
  return chips;
});

/** 抽屉里标签/演员的候选值按输入过滤 (真库几百个, 不给搜索没法用)。 */
const tagOptions = computed(() => {
  const q = tagQuery.value.trim().toLowerCase();
  const all = facets.value?.tags ?? [];
  return q ? all.filter((facet) => facet.value.toLowerCase().includes(q)) : all;
});
const actorOptions = computed(() => {
  const q = actorQuery.value.trim().toLowerCase();
  const all = facets.value?.actors ?? [];
  return q ? all.filter((facet) => facet.value.toLowerCase().includes(q)) : all;
});

/** 点同一个值第二次就取消该条件。标签/演员走多选数组 (点一下加进去, 再点一下拿出来)。 */
async function applyFilter(key: FilterKey, value: string): Promise<void> {
  if (!value) return;
  if (key === "tag") return toggleFacet(tagFilters, value);
  if (key === "actor") return toggleFacet(actorFilters, value);
  if (filters.value[key] === value) delete filters.value[key];
  else filters.value[key] = value;
  page.value = 0;
  clearPicked();
  await refreshItems();
}

/** 多选维度点一下: 有就去掉, 没有就加进去。 */
async function toggleFacet(target: typeof tagFilters, value: string): Promise<void> {
  target.value = target.value.includes(value) ? target.value.filter((item) => item !== value) : [...target.value, value];
  page.value = 0;
  clearPicked();
  await refreshItems();
}

/** 开/关筛选抽屉。打开时顺手把候选值拉一遍 (库可能换了)。 */
async function toggleFilterDrawer(next?: boolean): Promise<void> {
  filterDrawer.value = next ?? !filterDrawer.value;
  if (!filterDrawer.value) {
    drawerScrollTop = drawerBody.value?.scrollTop ?? drawerScrollTop;
    return;
  }
  tagQuery.value = "";
  actorQuery.value = "";
  facets.value = await run("读取筛选项", () => api.itemFacets({ libraryId: selectedId.value ?? undefined }));
  // 等候选值渲染完再放回滚动位置 —— 内容还没挂上去时设 scrollTop 会被夹成 0
  await nextTick();
  if (drawerBody.value) drawerBody.value.scrollTop = drawerScrollTop;
}

/** 输入即搜, 但压到 300ms 一次 —— 边打字边查库会让列表一直闪。 */
let searchTimer: ReturnType<typeof setTimeout> | null = null;
function onSearchInput(): void {
  if (searchTimer) clearTimeout(searchTimer);
  searchTimer = setTimeout(() => {
    searchTimer = null;
    void applySearch();
  }, 300);
}

async function applySearch(): Promise<void> {
  const q = searchDraft.value.trim();
  if (q) filters.value.q = q;
  else delete filters.value.q;
  page.value = 0;
  clearPicked();
  await refreshItems();
}

async function clearFilters(): Promise<void> {
  filters.value = {};
  tagFilters.value = [];
  actorFilters.value = [];
  onlyFavorites.value = false;
  onlyMissing.value = false;
  onlyCracked.value = false;
  searchDraft.value = "";
  page.value = 0;
  clearPicked();
  await refreshItems();
}

/**
 * 只看收藏。
 *
 * 不塞进 filters: 那张表是「字段 = 值」的字符串。收藏是一个开关, 而且它和
 * 库、筛选是可以叠的 —— 合进去会让 clearFilters、URL 状态、计数口径都变浑。
 */
async function toggleFavoritesOnly(): Promise<void> {
  onlyFavorites.value = !onlyFavorites.value;
  page.value = 0;
  clearPicked();
  await refreshItems();
}

/**
 * 只看缺封面。
 *
 * 这就是「下载图片」报了一串失败之后, 人想做的事: 把那几条筛出来一键补。
 * 口径是**缓存里没有海报**(见 core 的 `missing: "poster"`), 不是"来源没给 url" ——
 * 后者会把还没下载的条目也算进来, 筛出来的清单没人敢全选。
 */
async function toggleMissingOnly(): Promise<void> {
  onlyMissing.value = !onlyMissing.value;
  page.value = 0;
  clearPicked();
  await refreshItems();
}

/** 只看破解版。与「缺封面」同理: 这是"要干活"的入口, 不是「字段 = 值」的筛选。 */
async function toggleCrackedOnly(): Promise<void> {
  onlyCracked.value = !onlyCracked.value;
  page.value = 0;
  clearPicked();
  await refreshItems();
}

/**
 * 点星标。
 *
 * 成功后就地改这一条, 不整页重取: 重取会重算三个全表计数 (见 known-issues #1),
 * 点个星标不该付那个代价。开着「只看收藏」时取消收藏要让行消失, 才重取一页。
 */
async function toggleFavorite(item: KuraItem): Promise<void> {
  const next = !item.favoritedAt;
  const result = await api.favoriteItem(item.key, next);
  item.favoritedAt = result.favoritedAt;
  favoritesTotal.value = Math.max(0, favoritesTotal.value + (next ? 1 : -1));
  if (onlyFavorites.value && !next) await refreshItems();
}



async function goPage(next: number): Promise<void> {
  // 按钮已经 disabled, 这里拦键盘/程序调用: 主进程算一页是同步的, 排队没有意义
  if (listBusy.value) return;
  page.value = Math.min(Math.max(next, 0), pageCount.value - 1);
  pageInput.value = String(page.value + 1);
  await refreshItems();
}

/**
 * 切换列表 / 海报墙。
 *
 * 必须回第 1 页: 一页的条数跟着视图变 (100 ↔ 60), 留在第 4 页会直接越界
 * —— 用户看到的是空列表, 会以为库空了。
 */
async function setViewMode(next: "list" | "wall"): Promise<void> {
  if (viewMode.value === next) return;
  viewMode.value = next;
  localStorage.setItem("kura.view", next);
  await goPage(0);
}

/**
 * IPC 抛出来的错误会被 Electron 包一层 `Error invoking remote method 'x': AppError: 真正原因`。
 * 直接把整串丢到界面上, 用户看到的就是一坨; 这里只留真正的原因。
 */
function ipcErrorMessage(err: unknown): string {
  const raw = err instanceof Error ? err.message : String(err);
  return raw.replace(/^Error invoking remote method '[^']*':\s*/, "").replace(/^AppError:\s*/, "");
}

async function run<T>(label: string, fn: () => Promise<T>): Promise<T | null> {
  busy.value = true;
  error.value = null;
  note.value = null;
  try {
    return await fn();
  } catch (err) {
    error.value = `${label}失败: ${err instanceof Error ? err.message : String(err)}`;
    return null;
  } finally {
    busy.value = false;
  }
}

function startRename(library: KuraLibrary): void {
  renamingId.value = library.id;
  renameDraft.value = library.name;
  renameOrganizeDraft.value = library.organizeEnabled !== false;
  // 只把光标放到末尾, 不做全选: 深色主题下"全选高亮"的默认样式是一团灰,
  // 看着像输入框坏了。想整段替换的人按 Ctrl+A 就行。
  void nextTick(() => {
    const input = renameInput.value;
    if (!input) return;
    input.focus();
    input.setSelectionRange(input.value.length, input.value.length);
  });
}

function cancelRename(): void {
  renamingId.value = null;
  renameDraft.value = "";
  renameOrganizeDraft.value = true;
}

async function commitRename(library: KuraLibrary): Promise<void> {
  // 回车和失焦会连发, 第二次进来时 renamingId 已经清空, 直接忽略
  if (renamingId.value !== library.id) return;
  const name = renameDraft.value.trim();
  const organize = renameOrganizeDraft.value;
  const nameChanged = name !== "" && name !== library.name;
  const organizeChanged = organize !== (library.organizeEnabled !== false);
  renamingId.value = null;
  if (!nameChanged && !organizeChanged) return;

  let finalName = library.name;
  if (nameChanged) {
    const updated = await run("改名", () => api.renameLibrary(library.id, name));
    if (!updated) return;
    finalName = updated.name;
  }
  if (organizeChanged) {
    const updated = await run("切换整理开关", () => api.setLibraryOrganize(library.id, organize));
    if (!updated) {
      // 名字已经改成功了, 别让"改名结果"因为开关失败而看不见
      if (nameChanged) {
        await refreshAll();
        note.value = `已改名为 ${finalName}`;
      }
      return;
    }
    if (library.id === selectedId.value) plan.value = null;
  }

  await refreshAll();
  const organizeNote = organize ? "已允许整理" : "已设为只索引: 不会移动/改名/写 NFO";
  if (nameChanged && organizeChanged) note.value = `已改名为 ${finalName}, ${organizeNote}`;
  else if (nameChanged) note.value = `已改名为 ${finalName}`;
  else note.value = organizeNote;
}

async function addLibrary(domain: "av" | "video" = "av"): Promise<void> {
  libMenu.value = false;
  // 浏览器不能弹 Electron 目录框: 走服务端目录浏览/手填, 再把路径放进请求体
  if (api.transport === "http") {
    pathPicker.value = {
      mode: "add",
      domain,
      title: `选择${domain === "video" ? "影视" : "番号制"}媒体库根目录`,
    };
    return;
  }
  await finishAddLibrary(domain);
}

async function finishAddLibrary(domain: "av" | "video", root?: string): Promise<void> {
  const library = await run("添加媒体库", () => api.addLibrary(domain, root));
  if (library) {
    closeAllDetailTabs();
    await refreshAll();
    selectedId.value = library.id;
    syncDimensionFromSelected();
    note.value = `已添加 ${library.name}`;
  }
}

/** 删库: 只删库与文件索引, 磁盘上什么都不动。 */
async function removeLibrary(library: KuraLibrary): Promise<void> {
  try {
    const result = await api.removeLibrary(library.id);
    removingId.value = null;
    if (selectedId.value === library.id) selectedId.value = null;
    // 删库可能让打开的详情条目一起消失, 别留死 tab
    closeAllDetailTabs();
    await refreshAll();
    note.value = `已删除库「${result.library.name}」: 索引里的 ${result.removedFiles} 个文件已移除, 磁盘上的文件一个都没动。${
      result.removedItems > 0 ? ` 顺带删掉 ${result.removedItems} 个已经没有文件指向的条目。` : ""
    }`;
  } catch (err) {
    errors.value.push(`删除媒体库: ${err instanceof Error ? err.message : String(err)}`);
  }
}

/** 切换范围: 列表、未识别、计数都跟着变。 */
/** 侧栏库行: 按下只记位置, 移动超过阈值才当成拖拽 —— 否则点一下也会触发重排。 */
function onLibPointerDown(event: PointerEvent, id: number): void {
  if (event.button !== 0) return;
  dragOrigin = { id, y: event.clientY, active: false };
  window.addEventListener("pointermove", onLibPointerMove);
  window.addEventListener("pointerup", onLibPointerUp, { once: true });
}

function onLibPointerMove(event: PointerEvent): void {
  if (!dragOrigin) return;
  if (!dragOrigin.active) {
    if (Math.abs(event.clientY - dragOrigin.y) < 6) return;
    dragOrigin.active = true;
    dragId.value = dragOrigin.id;
  }
  dragOffset.value = event.clientY - dragOrigin.y;
  // 鼠标下面那一行就是落点。用 elementFromPoint 而不是给每行绑 dragover:
  // 行里有表单/按钮, 事件会落在子元素上, 自己算反而更简单。
  const element = document.elementFromPoint(event.clientX, event.clientY);
  const row = element?.closest("[data-library-id]") as HTMLElement | null;
  const id = row?.dataset.libraryId;
  dragOverId.value = id ? Number(id) : dragOverId.value;
  event.preventDefault();
}

async function onLibPointerUp(): Promise<void> {
  window.removeEventListener("pointermove", onLibPointerMove);
  const origin = dragOrigin;
  dragOrigin = null;
  const from = origin?.active ? libraries.value.findIndex((library) => library.id === origin.id) : -1;
  const to = libraries.value.findIndex((library) => library.id === dragOverId.value);
  const active = dragId.value !== null;
  dragId.value = null;
  dragOverId.value = null;
  dragOffset.value = 0;
  if (!active || from < 0 || to < 0 || from === to) return;

  const rects = captureLibRects();
  const next = [...libraries.value];
  const [moved] = next.splice(from, 1);
  if (!moved) return;
  next.splice(to, 0, moved);
  // 先本地生效: 拖完手一松就该看到结果, 不该等 IPC 回来
  libraries.value = next;
  await nextTick();
  animateLibReflow(rects);
  try {
    const saved = await api.reorderLibraries(next.map((library) => library.id));
    if (saved.length) libraries.value = saved;
  } catch (err) {
    error.value = `保存库顺序失败: ${err instanceof Error ? err.message : String(err)}`;
    libraries.value = (await api.libraries()) ?? libraries.value;
  }
}

/**
 * 拖动时被拖那行的位置 —— 跟着鼠标走。
 *
 * 只动这一行, 不做"其他行让位": 让位要算每行高度 + gap, 行高又随内容(有没有路径行)
 * 变化, 累起来会把行推出容器、甚至看不见。落点用那条主色线指示, 松手后统一做
 * FLIP 动画归位 —— 简单、可预测。
 */
function libRowStyle(index: number): Record<string, string> {
  if (dragId.value === null) return {};
  const from = libraries.value.findIndex((library) => library.id === dragId.value);
  if (index !== from) return {};
  return { transform: `translateY(${dragOffset.value}px)`, zIndex: "5" };
}

/** 记下每行现在的位置, 重排后据此算"从哪儿滑过来"。 */
function captureLibRects(): Map<number, number> {
  const map = new Map<number, number>();
  for (const row of document.querySelectorAll<HTMLElement>("[data-library-id]")) {
    const id = Number(row.dataset.libraryId);
    if (!Number.isNaN(id)) map.set(id, row.getBoundingClientRect().top);
  }
  return map;
}

/** FLIP: 先把行按"原来的位置"摆回去, 下一帧再放开 —— 浏览器就补出过渡。 */
function animateLibReflow(before: Map<number, number>): void {
  for (const row of document.querySelectorAll<HTMLElement>("[data-library-id]")) {
    const id = Number(row.dataset.libraryId);
    const oldTop = before.get(id);
    if (oldTop === undefined) continue;
    const delta = oldTop - row.getBoundingClientRect().top;
    if (Math.abs(delta) < 1) continue;
    row.style.transition = "none";
    row.style.transform = `translateY(${delta}px)`;
    // 读一次布局: 不强制回流的话, "设 transform"和"清 transform"会并进同一帧,
    // 过渡根本不会触发
    void row.offsetHeight;
    requestAnimationFrame(() => {
      row.style.transition = "";
      row.style.transform = "";
    });
  }
}

/**
 * 把当前选中库的模板反查成「整理维度」下拉的值, 让下拉显示"现在是什么"。
 *
 * 换库时要重算: 库1 是 `{content_type}/{studio}/{number}` (按类型), 库3 是
 * `{actor}/{number}` (按演员), 只刷新条目不清下拉的话, 切过去还停在旧维度上,
 * 顺手点「切换」就把别的库的模板写进这个库了。
 * 用户自己改下拉不会动模板, 所以不存在"被打断"的问题 —— 只有点「切换」才落库。
 */
function syncDimensionFromSelected(): void {
  const current = libraries.value.find((library) => library.id === selectedId.value);
  dimension.value = matchDimensionId(current?.template, info.value?.dimensions ?? []);
}

function selectLibrary(id: number | null): void {
  selectedId.value = id;
  page.value = 0;
  picked.value = [];
  closeAllDetailTabs();
  // 窄屏抽屉里选库后顺手收起, 不然抽屉盖着刚切过来的列表
  sideOpen.value = false;
  // 选库当下就同步下拉, 不必等条目/待办那几路请求回来
  syncDimensionFromSelected();
  void onScopeChange();
}

async function onScopeChange(): Promise<void> {
  page.value = 0;
  picked.value = [];
  // 换库/换范围后旧详情 tab 指向的条目可能已经不在范围里了, 一并关掉
  closeAllDetailTabs();
  // 模板里「全部库」是模板直接改 selectedId 的, 不走 selectLibrary, 这里兜住
  syncDimensionFromSelected();
  await refreshItems();
  await refreshUnparsed();
  await refreshTodo();
}

/** 扫描。`force` 用于"确实删了很多文件"的场景 —— 平时走安全阀保护。 */
async function scanLibrary(force: boolean): Promise<void> {
  // 选中"全部库"时挨个扫: 用户看到的是"全库", 扫一半就成了另一个 bug
  if (selectedId.value === null) {
    const targets = [...libraries.value];
    if (targets.length === 0) return;
    const reports: { name: string; counts: KuraScanReport["counts"] }[] = [];
    for (const library of targets) {
      const report = await run(`扫描 ${library.name}`, () => api.scan(library.id, { force }));
      if (!report) break;
      reports.push({ name: library.name, counts: report.counts });
    }
    if (reports.length > 0) {
      const sum = (field: "added" | "removed" | "retyped") => reports.reduce((acc, r) => acc + r.counts[field], 0);
      note.value = `扫描 ${reports.length} 个库: 新增 ${sum("added")} · 移除 ${sum("removed")} 条索引${sum("retyped") ? ` · 修正类型 ${sum("retyped")} 条` : ""}`;
      await refreshAll();
    }
    return;
  }
  events.value = [];
  const report = await run("扫描", () => api.scan(selectedId.value!, { force }));
  if (report) {
    const { counts } = report;
    // 影视库的"未识别"是**目录级**的(一个目录 = 一部剧/电影), av 库是文件级的。
    // 两者混着说会出现"未识别 2"但页签写着 10 的自相矛盾。
    note.value = isVideoMode.value
      ? `扫描完成: 新增 ${counts.added} 个文件 · 待绑定目录 ${counts.shows} 个${
          counts.unparsed ? ` (其中 ${counts.unparsed} 个文件认不出集号)` : ""
        }${counts.auxiliary ? ` · 跳过辅助媒体 ${counts.auxiliary}` : ""}`
      : `扫描完成: 新增 ${counts.added} · 更新 ${counts.updated} · 未变 ${counts.unchanged} · 未识别 ${counts.unparsed}${counts.auxiliary ? ` · 跳过辅助媒体 ${counts.auxiliary}` : ""}${counts.retyped ? ` · 修正内容类型 ${counts.retyped} 条` : ""}`;
    // 扫描不再读 nfo: 有 nfo 没读进来时明确告诉人下一步做什么, 别静默丢功能。
    nfoHint.value = counts.nfoPending ?? 0;
    page.value = 0;
    await refreshAll();
    return;
  }
  // 安全阀拦下来时把话说清楚: 这不是 bug, 是"库根可能没挂载完整"
  const message = errors.value.at(-1) ?? "";
  if (message.includes("已中止")) {
    note.value = `${message} —— 确认目录完整后重试; 若确实删了这么多, 到「更多操作」里点「强制扫描」`;
  }
}

async function doScan(): Promise<void> {
  await scanLibrary(false);
}

async function forceScan(): Promise<void> {
  await scanLibrary(true);
}

async function doScrape(): Promise<void> {
  // 有任务行就会出现在「任务」页, 所以直接把视图切过去 —— 否则人不知道进度去哪看。
  tab.value = "tasks";
  runningLabel.value = `刮削 · ${selected.value?.name ?? "全部库"}`;
  progress.value = { index: 0, total: 0, key: "准备中", ok: true };
  // 不再固定 20 条: 待刮削多少就跑多少(进度与停止已有)
  const batch = await run("刮削", () => api.scrapePending(pendingTotal.value || 1000));
  progress.value = null;
  runningLabel.value = "";
  if (batch) {
    const failed = batch.reports.filter((report) => !report.ok);
    note.value = batch.cancelled
      ? `已取消: 完成 ${batch.reports.length}/${batch.total} 条`
      : `刮削 ${batch.reports.length} 条, 失败 ${failed.length} 条${failed[0]?.error ? ` (${failed[0].error})` : ""}`;
    // 刮完不代表 Emby 看得到: nfo 还是旧的。数一下有多少条能写回, 给一条可点的提示。
    nfoHint.value = batch.reports.filter((report) => report.ok).length;
    await refreshAll();
  }
}

async function translateAll(): Promise<void> {
  if (!info.value?.translate) {
    note.value = "先在「设置」里配置 LLM 并打开翻译开关";
    return;
  }
  tab.value = "tasks";
  runningLabel.value = "翻译 · 待处理";
  translateProgress.value = { index: 0, total: 0, key: "准备中" };
  const result = await run("批量翻译", () => api.translatePending(1000));
  translateProgress.value = null;
  runningLabel.value = "";
  if (result) {
    await refreshAll();
    note.value = describeTranslate(result);
  }
}

/** 别再拿"处理了多少条"当"翻译成功多少条" —— 全部失败时两者长得一样。 */
function describeTranslate(result: { count: number; cancelled: boolean; translated?: number; failed?: number; skipped?: number; repaired?: number; reports?: { error?: string }[] }): string {
  const translated = result.translated ?? 0;
  const failed = result.failed ?? 0;
  const skipped = result.skipped ?? 0;
  const parts = [`成功 ${translated} 条`];
  if (failed > 0) parts.push(`失败 ${failed} 条`);
  if (skipped > 0) parts.push(`无变化 ${skipped} 条`);
  if (result.repaired) parts.unshift(`缓存恢复 ${result.repaired} 条`);
  const head = result.cancelled ? `翻译已取消 (处理 ${result.count} 条)` : `翻译处理 ${result.count} 条`;
  const firstError = result.reports?.find((report) => report.error)?.error;
  if (failed > 0 && firstError) errors.value = [`翻译失败: ${firstError}`];
  const tail = translated === 0 && failed > 0 ? " —— 先点「测试 LLM」看模型为什么不通" : "";
  return `${head}: ${parts.join(" · ")}${tail}`;
}

async function translateSelected(): Promise<void> {
  if (picked.value.length === 0) return;
  tab.value = "tasks";
  runningLabel.value = `翻译选中 · ${picked.value.length} 条`;
  translateProgress.value = { index: 0, total: picked.value.length, key: "准备中" };
  // 必须传普通数组: picked 是 Vue 的响应式代理, IPC 的结构化克隆克隆不了它
  // (报错是 "An object could not be cloned")。
  const keys = [...picked.value];
  const result = await run("翻译选中", () => api.translateItems(keys));
  translateProgress.value = null;
  runningLabel.value = "";
  if (result) {
    note.value = describeTranslate(result);
    await refreshAll();
  }
}

async function cancelTranslate(): Promise<void> {
  await api.cancelTranslate();
  note.value = "正在停止翻译…";
}

async function cancelScrape(): Promise<void> {
  await api.cancelScrape();
  note.value = "正在停止…已发出的请求会立刻中断";
}

/* ---------- 条目选择与详情 ---------- */

function toggle(key: string): void {
  picked.value = picked.value.includes(key) ? picked.value.filter((item) => item !== key) : [...picked.value, key];
}

/** 当前页的 key。跨页选择的一切判断都基于它, 而不是"已选条数 == 本页条数"。 */
const pageKeys = computed(() => items.value.map((item) => item.key));
const pagePickedCount = computed(() => pageKeys.value.filter((key) => picked.value.includes(key)).length);
const pageAllPicked = computed(() => pageKeys.value.length > 0 && pagePickedCount.value === pageKeys.value.length);
/** 本页只选了一部分: 复选框要显示成"半选", 否则人以为没选。 */
const pageSomePicked = computed(() => pagePickedCount.value > 0 && !pageAllPicked.value);

/**
 * 全选 = **本页**全选, 与已选的那批合并。
 *
 * 以前是按"本页"整体覆盖: 第 1 页选了 100 条, 翻到第 2 页点全选, 第 1 页的直接没了。
 * 现在是并集; 本页已经全选时再点一次才取消本页 (不影响别的页)。
 */
function toggleAll(): void {
  if (pageAllPicked.value) {
    const onPage = new Set(pageKeys.value);
    picked.value = picked.value.filter((key) => !onPage.has(key));
    return;
  }
  picked.value = [...new Set([...picked.value, ...pageKeys.value])];
}

/** 换库 / 换筛选 / 换搜索词: 已选的那批已经不在眼前了, 一律清掉, 免得盲操作。 */
function clearPicked(): void {
  picked.value = [];
}

/** 全选**当前筛选结果的全部 N 条**(不分页)。一条 key 一个字符串, 不用搬整条字段。 */
async function pickAllMatching(): Promise<void> {
  const result = await run("全选", () =>
    api.itemKeys({
      ...filters.value,
      libraryId: selectedId.value ?? undefined,
      state: filters.value.state as "unscraped" | "scraped" | "exhausted" | undefined,
      ...(tagFilters.value.length > 0 ? { tags: [...tagFilters.value] } : {}),
      ...(actorFilters.value.length > 0 ? { actors: [...actorFilters.value] } : {}),
      ...(onlyFavorites.value ? { favorite: true } : {}),
      ...(onlyMissing.value ? { missing: "poster" as const } : {}),
      ...(onlyCracked.value ? { cracked: true } : {}),
      sort: sort.value ? { ...sort.value } : undefined,
    }),
  );
  if (result) picked.value = [...result.keys];
}

/** 展开一条任务的失败清单(从 jsonl 读, 不查库)。 */
async function toggleTaskFailures(task: KuraTask): Promise<void> {
  if (openTaskId.value === task.id) {
    openTaskId.value = null;
    taskFailureList.value = [];
    return;
  }
  openTaskId.value = task.id;
  taskFailureList.value = (await api.taskFailures(task.id)) ?? [];
}

/**
 * 任务时间: 年月日 + 时分。
 *
 * 只给 `15:20` 的话, 昨天的任务和刚才的任务看起来一模一样; 只给月日又看不出去年那批 ——
 * 任务历史是按「做过多轮」用的, 年份必须写上。
 */
function formatTime(seconds: number | null): string {
  if (!seconds) return "—";
  const date = new Date(seconds * 1000);
  const pad = (value: number): string => String(value).padStart(2, "0");
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())} ${pad(date.getHours())}:${pad(date.getMinutes())}`;
}

/** 「停止」按钮按当前在跑的东西分派 —— 三者共用一个 AbortController。 */
async function cancelRunning(): Promise<void> {
  await api.cancelScrape();
}

/** 任务类型与状态在库里是英文枚举, 界面上必须说人话。 */
function taskTypeLabel(type: string): string {
  const label = TASK_TYPE_LABEL[type];
  return label ?? type;
}

function taskStatusLabel(status: string): string {
  return TASK_STATUS_LABEL[status] ?? status;
}

/**
 * 停一个任务。
 *
 * 运行中的任务没有守护进程可杀, 只能 abort 界面这一侧的信号 —— 命令行发起的任务
 * 停不了, 那时后端会明确说"不是本界面发起的", 不要在这里假装成功。
 */
async function stopTask(task: KuraTask): Promise<void> {
  const result = await run("停止任务", () => api.stopTask(task.id));
  if (!result?.stopped) return;
  note.value = `已请求停止 #${task.id} (${taskTypeLabel(task.type)}), 正在收尾`;
  await refreshAll();
}

/** 重跑 = 立刻再跑一遍。onlyFailed 时只跑那条任务里失败的番号。 */
async function retryTask(task: KuraTask, onlyFailed: boolean): Promise<void> {
  runningLabel.value = `${taskTypeLabel(task.type)} · ${onlyFailed ? "重跑失败项" : "整批重跑"}`;
  tab.value = "tasks";
  const rerun = await run("重跑任务", () => api.retryTask(task.id, onlyFailed));
  runningLabel.value = "";
  openTaskId.value = null;
  taskFailureList.value = [];
  await refreshAll();
  if (rerun) note.value = `已重跑 #${task.id} → 新任务 #${rerun.taskId} (${rerun.count} 条)`;
}

/** tab 上显示的短标签: 编号 (+ 短标题); 过长交给 CSS 截断。 */
function detailTabTitleFromItem(item: KuraItem): string {
  const number = item.number || item.key;
  const title = displayTitle(item);
  if (!title || title === number || title === "未刮削") return number;
  return `${number} · ${title}`;
}

function detailTabTitle(key: string): string {
  return detailStates.value[key]?.label ?? key;
}

function createDetailState(item: KuraItem): DetailTabState {
  return {
    label: detailTabTitleFromItem(item),
    item,
    episodeView: null,
    itemDirs: [],
    seasonDraft: {},
    revealDirs: null,
    unbindConfirm: false,
    scrapedNote: "",
    rescraping: false,
    loadSeq: 0,
  };
}

/** 拉一次这个详情 tab 的最新条目 + 集列表；切回来/pin 改类型后也靠它避免旧数据。 */
async function refreshDetailTab(key: string): Promise<void> {
  const state = detailStates.value[key];
  if (!state) return;
  const seq = ++state.loadSeq;
  try {
    const fresh = await api.item(key);
    const current = detailStates.value[key];
    if (!current || current.loadSeq !== seq) return;
    if (!fresh) {
      // 条目已经不在库里（被合并/解绑/删库）: 别留一个死 tab
      closeDetailTab(key);
      return;
    }
    current.item = fresh;
    current.label = detailTabTitleFromItem(fresh);
    await loadEpisodes(key, fresh.domain, seq);
  } catch (err) {
    if (detailStates.value[key] === state && state.loadSeq === seq) {
      error.value = `读取条目失败: ${err instanceof Error ? err.message : String(err)}`;
    }
  }
}

async function openDetail(item: KuraItem): Promise<void> {
  // 从列表进详情: 记下滚动位置 + 收起筛选抽屉 (抽屉是 v-if 渲染的, 留在后面一回来就盖住列表)
  rememberListScroll();
  if (filterDrawer.value) void toggleFilterDrawer(false);
  const key = item.key;
  if (!detailStates.value[key]) {
    detailStates.value = { ...detailStates.value, [key]: createDetailState(item) };
  }
  if (!detailTabs.value.includes(key)) {
    detailTabs.value = [...detailTabs.value, key];
  }
  tab.value = detailTabId(key);
  // 焦点落到「返回条目」: 换 tab 后原来的列表已经卸载, 键盘焦点不能悬在不存在的元素上
  await nextTick();
  detailBackEl.value?.focus();
  await refreshDetailTab(key);
}

/** 点 tab 条上已有的详情 tab: 只激活它，并重新拉一次最新数据（pin/改类型后的旧状态不残留）。 */
function activateDetailTab(key: string): void {
  if (!detailTabs.value.includes(key)) return;
  const next = detailTabId(key);
  if (tab.value === next) return;
  tab.value = next;
  void refreshDetailTab(key);
}

/**
 * 关掉一个详情 tab。
 *
 * 状态随 tab 一起删，不会留下死数据；关的是当前 tab 时优先切到相邻详情 tab，
 * 没有相邻的就回「条目」tab。
 */
function closeDetailTab(key: string): void {
  const index = detailTabs.value.indexOf(key);
  if (index === -1) return;
  const wasActive = tab.value === detailTabId(key);
  const nextTabs = detailTabs.value.filter((item) => item !== key);
  detailTabs.value = nextTabs;
  const nextStates = { ...detailStates.value };
  delete nextStates[key];
  detailStates.value = nextStates;
  if (!wasActive) return;
  const neighbor = nextTabs[index] ?? nextTabs[index - 1] ?? null;
  if (neighbor) {
    tab.value = detailTabId(neighbor);
    void refreshDetailTab(neighbor);
  } else {
    tab.value = "items";
  }
}

/** 切库/删库/换范围时关掉全部详情 tab（这些条目的身份/文件集合已经变了）。 */
function closeAllDetailTabs(fallback: BaseTab = "items"): void {
  const wasDetail = isDetailTab.value;
  detailTabs.value = [];
  detailStates.value = {};
  if (wasDetail) tab.value = fallback;
}

/** 改绑会换 key: 把旧 key 的 tab 原位换成新 key 的 tab，不留指向旧身份的 tab。 */
function replaceDetailTab(oldKey: string, newKey: string, item: KuraItem): void {
  const wasActive = tab.value === detailTabId(oldKey);
  const oldIndex = detailTabs.value.indexOf(oldKey);
  const nextStates = { ...detailStates.value };
  delete nextStates[oldKey];
  nextStates[newKey] = createDetailState(item);
  detailStates.value = nextStates;
  if (oldKey === newKey) {
    if (wasActive) tab.value = detailTabId(newKey);
    return;
  }
  const rest = detailTabs.value.filter((key) => key !== oldKey && key !== newKey);
  const insertAt = Math.min(Math.max(oldIndex, 0), rest.length);
  const nextTabs = oldIndex >= 0 ? [...rest.slice(0, insertAt), newKey, ...rest.slice(insertAt)] : [...rest, newKey];
  detailTabs.value = nextTabs;
  if (wasActive) tab.value = detailTabId(newKey);
}

/** 「返回条目」/ Esc: 切回条目 tab（详情 tab 仍留在 tab 条上，可用 × 关闭）。 */
function backToItems(): void {
  tab.value = "items";
}

/** tab 右键菜单的目标: 固定 tab / 可关闭的未识别与整理预览 / 详情 tab。 */
type TabMenuTarget =
  | { kind: "fixed"; id: BaseTab }
  | { kind: "view"; view: "unparsed" | "plan" }
  | { kind: "detail"; key: string };
type ClosableTab = Exclude<TabMenuTarget, { kind: "fixed" }>;

interface TabMenuItem {
  id: string;
  label: string;
  run: () => void;
}

const tabMenu = ref<{ x: number; y: number; target: TabMenuTarget } | null>(null);

function closableTabKey(tabToKey: ClosableTab): string {
  return tabToKey.kind === "view" ? `view:${tabToKey.view}` : `detail:${tabToKey.key}`;
}

function targetTabValue(target: TabMenuTarget): BaseTab | DetailTabId {
  if (target.kind === "fixed") return target.id;
  if (target.kind === "view") return target.view;
  return detailTabId(target.key);
}

/** tab 条上所有可关闭 tab 的视觉顺序: 未识别/整理预览在前, 详情 tab 在后。 */
function closableTabs(): ClosableTab[] {
  return [
    ...openViews.value.map((view): ClosableTab => ({ kind: "view", view })),
    ...detailTabs.value.map((key): ClosableTab => ({ kind: "detail", key })),
  ];
}

/** 这个 tab 右侧还有哪些可关闭 tab; 设置是固定 tab 且在最右端。 */
function closableRightOf(target: TabMenuTarget): ClosableTab[] {
  const all = closableTabs();
  if (target.kind === "fixed") {
    return target.id === "settings" ? [] : all;
  }
  const key = closableTabKey(target);
  const index = all.findIndex((tabToCheck) => closableTabKey(tabToCheck) === key);
  return index >= 0 ? all.slice(index + 1) : [];
}

function closableOthers(target: TabMenuTarget): ClosableTab[] {
  const all = closableTabs();
  if (target.kind === "fixed") return all;
  const key = closableTabKey(target);
  return all.filter((tabToCheck) => closableTabKey(tabToCheck) !== key);
}

/**
 * 批量关掉一组可关闭 tab。
 *
 * - `activate` 给定时（「关闭其他」）保留并激活该 tab；
 * - 否则当前激活 tab 被关掉时，优先切到相邻的可关闭 tab，没有就回「条目」；
 * - 详情 tab 的状态表同步删除，避免残留死数据。
 */
function closeClosableTabs(toClose: ClosableTab[], activate?: TabMenuTarget | null): void {
  if (toClose.length === 0) return;
  const beforeOrder = closableTabs();
  const closingKeys = new Set(toClose.map(closableTabKey));
  const activeClosableKey = activeDetailKey.value
    ? `detail:${activeDetailKey.value}`
    : tab.value === "unparsed" || tab.value === "plan"
      ? `view:${tab.value}`
      : null;
  const activeIndex = activeClosableKey
    ? beforeOrder.findIndex((tabToCheck) => closableTabKey(tabToCheck) === activeClosableKey)
    : -1;
  const activeWasClosed = activeClosableKey !== null && closingKeys.has(activeClosableKey);

  const closedViews = new Set(toClose.filter((tabToCheck) => tabToCheck.kind === "view").map((tabToCheck) => tabToCheck.view));
  const closedDetails = new Set(
    toClose.filter((tabToCheck) => tabToCheck.kind === "detail").map((tabToCheck) => tabToCheck.key),
  );
  if (closedViews.size > 0) openViews.value = openViews.value.filter((view) => !closedViews.has(view));
  if (closedDetails.size > 0) {
    detailTabs.value = detailTabs.value.filter((key) => !closedDetails.has(key));
    const nextStates = { ...detailStates.value };
    for (const key of closedDetails) delete nextStates[key];
    detailStates.value = nextStates;
  }

  if (activate) {
    const next = targetTabValue(activate);
    const changed = tab.value !== next;
    tab.value = next;
    if (activate.kind === "detail" && changed) void refreshDetailTab(activate.key);
    return;
  }
  if (!activeWasClosed) return;

  const remaining = new Set(closableTabs().map(closableTabKey));
  let nextTab: ClosableTab | null = null;
  if (activeIndex >= 0) {
    for (let index = activeIndex; index < beforeOrder.length; index++) {
      const candidate = beforeOrder[index];
      if (candidate && remaining.has(closableTabKey(candidate))) {
        nextTab = candidate;
        break;
      }
    }
    if (!nextTab) {
      for (let index = activeIndex - 1; index >= 0; index--) {
        const candidate = beforeOrder[index];
        if (candidate && remaining.has(closableTabKey(candidate))) {
          nextTab = candidate;
          break;
        }
      }
    }
  }
  if (nextTab?.kind === "view") {
    tab.value = nextTab.view;
  } else if (nextTab?.kind === "detail") {
    tab.value = detailTabId(nextTab.key);
    void refreshDetailTab(nextTab.key);
  } else {
    tab.value = "items";
  }
}

function tabMenuItemsFor(target: TabMenuTarget): TabMenuItem[] {
  const items: TabMenuItem[] = [];
  if (target.kind !== "fixed") {
    items.push({ id: "close", label: "关闭", run: () => closeClosableTabs([target]) });
  }
  const others = closableOthers(target);
  if (others.length > 0) {
    items.push({ id: "close-others", label: "关闭其他", run: () => closeClosableTabs(others, target) });
  }
  const right = closableRightOf(target);
  if (right.length > 0) {
    items.push({ id: "close-right", label: "关闭右侧", run: () => closeClosableTabs(right) });
  }
  if (detailTabs.value.length > 0) {
    items.push({
      id: "close-details",
      label: "关闭全部详情标签",
      run: () => closeClosableTabs(detailTabs.value.map((key): ClosableTab => ({ kind: "detail", key }))),
    });
  }
  return items;
}

const tabMenuItems = computed<TabMenuItem[]>(() => (tabMenu.value ? tabMenuItemsFor(tabMenu.value.target) : []));

function openTabMenu(event: MouseEvent, target: TabMenuTarget): void {
  event.preventDefault();
  event.stopPropagation();
  const items = tabMenuItemsFor(target);
  if (items.length === 0) {
    tabMenu.value = null;
    return;
  }
  // 靠近窗口右/下边时收回来，菜单项不会跑到屏幕外点不到
  const width = 210;
  const height = items.length * 37 + 20;
  tabMenu.value = {
    x: Math.min(event.clientX, Math.max(8, window.innerWidth - width)),
    y: Math.min(event.clientY, Math.max(8, window.innerHeight - height)),
    target,
  };
}

function openFixedTabMenu(event: MouseEvent, id: BaseTab): void {
  openTabMenu(event, { kind: "fixed", id });
}

function openViewTabMenu(event: MouseEvent, view: "unparsed" | "plan"): void {
  openTabMenu(event, { kind: "view", view });
}

function openDetailTabMenu(event: MouseEvent, key: string): void {
  openTabMenu(event, { kind: "detail", key });
}

function runTabMenuItem(item: TabMenuItem): void {
  tabMenu.value = null;
  item.run();
}

function closeTabMenu(): void {
  tabMenu.value = null;
}

/** 点击菜单外部（含右键到别的 tab）时收掉菜单；菜单内部点击保留给菜单项。 */
function onWindowPointerDown(event: PointerEvent): void {
  if (!tabMenu.value) return;
  const target = event.target as HTMLElement | null;
  if (target?.closest(".tab-menu")) return;
  closeTabMenu();
}

/**
 * 从详情里点可筛字段 / 标签 / 演员 / 片商: 先回列表再应用筛选。
 * 以前详情是侧栏, 筛完还能一边看条目一边看列表; 整页化之后不回去就看不到筛选结果。
 */
async function filterFromDetail(key: FilterKey, value: string): Promise<void> {
  backToItems();
  await nextTick();
  await applyFilter(key, value);
}

/** 详情里就地补一张图, 省得为了一个条目去勾选列表。 */
async function fetchOneImage(key: string): Promise<void> {
  const result = await run("下载图片", () => api.fetchPoster(key));
  if (!result) return;
  const fresh = await api.item(key).catch(() => null);
  if (fresh) {
    const state = detailStates.value[key];
    if (state) {
      state.item = fresh;
      state.label = detailTabTitleFromItem(fresh);
    }
  }
  const saved = result.saved?.length ?? 0;
  // 删掉的旧竖版缩略图要说出来 —— 用户看不见磁盘, 只看到「文件少了」。
  const removed = result.removed?.length ?? 0;
  const notes = [
    saved ? `并复制 ${saved} 个文件到视频旁` : "",
    removed ? `清掉 ${removed} 个竖版缩略图` : "",
  ].filter(Boolean);
  note.value = result.poster
    ? `${key} 图片已缓存${notes.length ? `, ${notes.join(", ")}` : ""}`
    : `${key} 没取到海报`;
  await refreshItems();
}



async function scrapePicked(): Promise<void> {
  if (picked.value.length === 0) return;
  // 必须展开成普通数组: Vue 的 ref 背后是 Proxy, 结构化克隆(IPC)会直接抛
  // "An object could not be cloned"。
  tab.value = "tasks";
  runningLabel.value = `刮削选中 · ${picked.value.length} 条`;
  const result = await run("刮削", () => api.scrapeKeys([...picked.value]));
  runningLabel.value = "";
  if (result) {
    const failed = result.reports.filter((entry) => !entry.ok);
    note.value = `刮削 ${result.reports.length} 条, 失败 ${failed.length} 条${failed[0]?.error ? ` (${failed[0].error})` : ""}`;
    await refreshAll();
  }
}

async function postersPicked(): Promise<void> {
  if (picked.value.length === 0) return;
  // 一条失败不能带走整批: TMDB 上没有海报的条目、本地(ugc)条目根本没有图片来源,
  // 这些是**预期内**的结果, 报个数字就行, 不该让其余几十条一张都下不了。
  const keys = [...picked.value];
  const result = await run("下载图片", async () => {
    const outputs: { key: string; poster: unknown; thumb: unknown }[] = [];
    const failed: { key: string; error: string }[] = [];
    for (const key of keys) {
      try {
        outputs.push(await api.fetchPoster(key));
      } catch (err) {
        failed.push({ key, error: ipcErrorMessage(err) });
      }
    }
    return { outputs, failed };
  });
  if (result) {
    const { outputs, failed } = result;
    const thumbs = outputs.filter((entry) => entry.thumb).length;
    const tail = failed.length > 0 ? `, 失败 ${failed.length} 条 (如 ${failed[0]!.key}: ${failed[0]!.error})` : "";
    note.value = `已缓存 ${outputs.length} 条: 海报 ${outputs.filter((entry) => entry.poster).length} 张, 缩略图 ${thumbs} 张${tail} —— 整理时会复制进库`;
    // 补完图要让「缺封面 N」跟着降下来, 否则数字停在原地看着像没生效
    await refreshItems();
  }
}

/** 单条改类型: 只影响这条的刮削路由, 不动已有字段。 */
async function retypeOne(key: string, contentType: string): Promise<void> {
  const result = await run("改类型", () => api.retypeItem(key, contentType));
  if (!result) return;
  // `retypeItem` 回的是 core 的条目 (没有 coverUrl/panoramaUrl): 合并而不是直接替掉, 否则整页详情的图会消失
  if (result.item) {
    const state = detailStates.value[key];
    if (state) state.item = state.item ? { ...state.item, ...result.item } : result.item;
  }
  note.value = result.from === result.to ? `${key} 类型本来就是 ${TYPE_LABEL[result.to] ?? result.to}` : `${key} 类型改为 ${TYPE_LABEL[result.to] ?? result.to}`;
  await refreshItems();
}

/** 批量修正: 先只查(不动数据), 报出条数, 人确认后才写。 */
async function retypeDetect(): Promise<void> {
  const preview = await run("检查内容类型", () => api.retypeDetect(false));
  if (!preview) return;
  if (preview.changes.length === 0) {
    note.value = "没有内容类型判错的条目。";
    return;
  }
  const samples = preview.changes.slice(0, 5).map((c) => `${c.number} ${c.from}→${c.to}`).join(", ");
  const ok = window.confirm(
    `发现 ${preview.changes.length} 条类型判错 (例如 ${samples}${preview.changes.length > 5 ? " …" : ""})。\n\n` +
      "修正只改刮削路由; 已有字段不动, 但若库开着整理且用 {content_type} 目录, 下次整理会按新类型归档。\n\n确定修正吗?",
  );
  if (!ok) {
    note.value = `已取消, 未改动 (${preview.changes.length} 条待修)`;
    return;
  }
  const applied = await run("修正内容类型", () => api.retypeDetect(true));
  if (applied) {
    note.value = `已修正 ${applied.changes.length} 条内容类型`;
    await refreshAll();
  }
}

/**
 * 回写 NFO: 先干跑拿到清单, 人确认了才写。
 *
 * 这个动作改的是用户磁盘上的文件, 所以绝不允许"点了就跑" —— 而且默认跳过
 * 没联网刮过的条目(回写只是把旧值抄一遍)。
 */
/**
 * 同步 NFO: 先干跑, 把清单放进模态面板给人看, 确认后才写。
 *
 * 不能用 window.confirm —— 它只能塞纯文本: 2641 个文件的清单放不下、失败项标不红、
 * 也没法复制。面板里能滚动、能按原因看失败、失败项还能单独重跑。
 */
async function writeNfoFiles(numbers?: string[]): Promise<void> {
  if (!selected.value) return;
  nfoDialog.value = { open: true, phase: "preview", report: null, errorsOnly: false };
  nfoProgress.value = { index: 0, total: 0, key: "准备中" };
  const report = await run(
    "检查 NFO",
    () =>
      api.syncNfo({
        libraryId: selected.value!.id,
        ...(numbers ? { numbers } : {}),
      }),
  );
  nfoProgress.value = null;
  if (!report) {
    nfoDialog.value = { open: false, phase: "preview", report: null, errorsOnly: false };
    return;
  }
  nfoDialog.value = { open: true, phase: "preview", report: slimNfoReport(report), errorsOnly: false };
  if (report.created + report.written + report.imported === 0) {
    // 没有任何要改的: 不需要人再点一次"写入"
    nfoDialog.value.phase = "done";
  }
}

/** 面板里点「写入」/「重试失败项」。 */
async function applyNfoSync(): Promise<void> {
  const report = nfoDialog.value.report;
  if (!selected.value || !report) return;
  const failed = report.entries.filter((entry) => entry.error).map((entry) => entry.number);
  const numbers = nfoDialog.value.errorsOnly ? failed : undefined;
  nfoDialog.value.phase = "running";
  nfoProgress.value = { index: 0, total: 0, key: "准备中" };
  runningLabel.value = `同步 NFO · ${selected.value.name}${numbers ? " (重试失败项)" : ""}`;
  const applied = await run(
    "同步 NFO",
    () =>
      api.syncNfo({
        libraryId: selected.value!.id,
        apply: true,
        ...(numbers ? { numbers } : {}),
      }),
  );
  nfoProgress.value = null;
  runningLabel.value = "";
  if (applied) {
    nfoDialog.value = { open: true, phase: "done", report: slimNfoReport(applied), errorsOnly: false };
    nfoHint.value = 0;
    if (applied.imported > 0) await refreshAll();
    note.value = `NFO 同步完成: 写回 ${applied.written} · 新建 ${applied.created} · 读入 ${applied.imported}${applied.errors ? ` · 失败 ${applied.errors}` : ""}`;
  } else {
    nfoDialog.value.phase = "preview";
  }
}

/**
 * 面板只需要"有变化 + 失败"的条目 —— 把 4000 条 skip 塞进响应式状态会被 Vue 全量代理,
 * 渲染直接卡几秒(实测主进程探活往返 2.4s)。这里先瘦身: 丢掉 skip, 截断、砍掉长字段。
 */
function slimNfoReport(report: KuraNfoSyncReport): KuraNfoSyncReport {
  const keep = report.entries.filter((entry) => entry.action !== "skip" || entry.error);
  const limited = keep.slice(0, 500).map((entry) => ({
    ...entry,
    changed: entry.changed.slice(0, 3).map((text) => (text.length > 120 ? `${text.slice(0, 120)}…` : text)),
  }));
  return { ...report, entries: limited };
}

/** 面板里"只看失败"。 */
function nfoEntries(report: KuraNfoSyncReport): KuraNfoSyncEntry[] {
  const list = report.entries.filter((entry) => entry.action !== "skip");
  if (!nfoDialog.value.errorsOnly) return list;
  return report.entries.filter((entry) => entry.error);
}

async function togglePin(field: string): Promise<void> {
  const key = activeDetailKey.value;
  const state = activeDetailState.value;
  const item = state?.item;
  if (!key || !state || !item) return;
  const pinned = item.pinned.includes(field);
  const updated = await run("更新锁定", () =>
    api.updateItem(pinned ? { key, unpin: [field] } : { key, pin: [field] }),
  );
  if (updated) {
    // `updateItem` 也不带图片 URL: 保留当前详情的图, 只把锁定状态合并进来
    const current = detailStates.value[key];
    if (current) current.item = current.item ? { ...current.item, ...updated } : updated;
    // 列表里的锁标记也要跟着变, 不然要等下次刷新才更新。
    items.value = items.value.map((entry) => (entry.key === updated.key ? { ...entry, pinned: updated.pinned } : entry));
  }
}

function fieldValue(item: KuraItem, field: string): string {
  const value = (item as unknown as Record<string, unknown>)[field];
  if (value === undefined || value === null || value === "") return "";
  if (Array.isArray(value)) return value.join("、");
  return String(value);
}

/* ---------- 整理 ---------- */

async function toggleOrganize(event: Event): Promise<void> {
  if (selectedId.value === null) return;
  const enabled = (event.target as HTMLInputElement).checked;
  const updated = await run("切换整理开关", () => api.setLibraryOrganize(selectedId.value!, enabled));
  if (updated) {
    plan.value = null;
    await refreshAll();
    note.value = enabled ? "已允许整理" : "已设为只索引: 不会移动/改名/写 NFO";
  }
}

async function applyDimension(): Promise<void> {
  if (selectedId.value === null || !dimension.value) return;
  const updated = await run("切换整理维度", () => api.setLibraryTemplate(selectedId.value!, dimension.value));
  if (updated) {
    // 计划已失效, 清掉, 让用户重新预览
    plan.value = null;
    await refreshAll();
    note.value = `整理维度已切换为 ${info.value?.dimensions.find((item) => item.id === dimension.value)?.label ?? dimension.value}`;
  }
}


async function preview(): Promise<void> {
  if (selectedId.value === null) return;
  if (selected.value?.organizeEnabled === false) {
    note.value = "该库已设为只索引, 不会整理。要整理请先勾选「允许整理」。";
    return;
  }
  const report = await run("生成计划", () => api.organizePreview(selectedId.value!));
  if (report) {
    plan.value = report.plan;
    planWarnings.value = report.warnings ?? [];
    openView("plan");
    confirmApply.value = false;
  }
}

/** 打开整理预览页: 只索引库也允许进 (在那里能勾「允许整理」), 生成计划由 preview 判断。 */
async function openPlan(): Promise<void> {
  await preview();
  openView("plan");
}

async function apply(): Promise<void> {
  if (selectedId.value === null) return;
  organizeProgress.value = { index: 0, total: 0, key: "准备中" };
  runningLabel.value = "整理";
  const report = await run("整理", () => api.organizeApply(selectedId.value!));
  organizeProgress.value = null;
  runningLabel.value = "";
  if (report) {
    // 整理现在也是任务(Lee 任务页能看到跑到哪、失败在哪)
    void refreshTasks();
    plan.value = report.plan;
    planWarnings.value = report.warnings ?? [];
    const failed = (report.applied ?? []).filter((result) => !result.ok);
    const pruned = report.removedDirs?.length ?? 0;
    const leftover = report.leftoverDirs?.length ?? 0;
    const swept = report.removedFiles?.length ?? 0;
    note.value = `已整理, 失败 ${failed.length} 项${swept ? ` · 清掉 ${swept} 个残留文件` : ""}${
      pruned ? ` · 清理了 ${pruned} 个旧目录` : ""
    }${leftover ? ` · ${leftover} 个旧目录里还有你的文件, 没删` : ""}`;
    confirmApply.value = false;
    await refreshAll();
  }
}

/* ---------- 设置 ---------- */

/**
 * 查一下有没有新版。
 *
 * 只查不下载: 产物未签名, 自动更新在 Windows 上每次都要点"仍要运行", 不如把人送到
 * 发布页。失败也照常显示原因 —— 这条链路在部分地区经常不通, 得让人知道是网络问题,
 * 而不是以为自己已经是最新版。
 */
async function checkForUpdate(): Promise<void> {
  if (updateChecking.value) return;
  updateChecking.value = true;
  try {
    updateCheck.value = await api.checkUpdate();
  } catch (err) {
    updateCheck.value = {
      current: info.value?.version ?? "",
      latest: null,
      newer: false,
      url: null,
      publishedAt: null,
      error: err instanceof Error ? err.message : String(err),
    };
  } finally {
    updateChecking.value = false;
  }
}

async function saveConfig(): Promise<void> {
  const patch: {
    apiId?: string;
    affiliateId?: string;
    proxy?: string;
    llmBaseUrl?: string;
    llmApiKey?: string;
    llmModel?: string;
    translate?: boolean;
    saveImages?: boolean;
    suggestAliases?: boolean;
    scrapeConcurrency?: number;
    crackedKeywords?: string[];
    javdbCookie?: string;
    tmdbApiKey?: string;
  } = {};
  if (apiIdInput.value.trim()) patch.apiId = apiIdInput.value.trim();
  if (affiliateInput.value.trim()) patch.affiliateId = affiliateInput.value.trim();
  patch.proxy = proxyInput.value.trim();
  if (llmBaseUrlInput.value.trim()) patch.llmBaseUrl = llmBaseUrlInput.value.trim();
  if (llmApiKeyInput.value.trim()) patch.llmApiKey = llmApiKeyInput.value.trim();
  if (llmModelInput.value.trim()) patch.llmModel = llmModelInput.value.trim();
  if (tmdbKeyInput.value.trim()) patch.tmdbApiKey = tmdbKeyInput.value.trim();
  patch.translate = translateOn.value;
  patch.saveImages = saveImagesOn.value;
  patch.suggestAliases = suggestAliasesOn.value;
  patch.scrapeConcurrency = Number(scrapeConcurrencyInput.value);
  if (javdbCookieInput.value.trim()) patch.javdbCookie = javdbCookieInput.value.trim();
  patch.crackedKeywords = crackedKeywordsInput.value
    .split(/[,，]/)
    .map((word) => word.trim())
    .filter(Boolean);

  const changed =
    patch.apiId || patch.affiliateId || patch.proxy || patch.llmBaseUrl || patch.llmApiKey || patch.llmModel ||
    patch.tmdbApiKey ||
    patch.translate !== Boolean(config.value?.settings.translate) ||
    patch.saveImages !== (config.value?.settings.saveImages !== false) ||
    patch.suggestAliases !== (config.value?.settings.suggestAliases !== false) ||
    patch.scrapeConcurrency !== (config.value?.settings.scrapeConcurrency ?? 3) ||
    patch.crackedKeywords.join(",") !== (config.value?.settings.crackedKeywords ?? []).join(",") ||
    patch.javdbCookie !== undefined;
  if (!changed) {
    note.value = "没有改动";
    return;
  }
  const saved = await run("保存配置", () => api.configSet(patch));
  if (saved) {
    apiIdInput.value = "";
    affiliateInput.value = "";
    proxyInput.value = "";
    llmBaseUrlInput.value = "";
    llmApiKeyInput.value = "";
    llmModelInput.value = "";
    javdbCookieInput.value = "";
    tmdbKeyInput.value = "";
    tmdbTest.value = null;
    await refreshAll();
    note.value = `已保存到 ${config.value?.path ?? "配置文件"}`;
  }
}

async function toggleLanHardware(event: Event): Promise<void> {
  const enabled = (event.target as HTMLInputElement).checked;
  lanBusy.value = true;
  try {
    const next = await run(enabled ? "开启硬件转码" : "关闭硬件转码", () =>
      api.lanPlaySetHardware(enabled),
    );
    if (next) {
      lanPlay.value = next;
      note.value = enabled
        ? "已开启硬件转码（自动探测 NVENC / QSV / AMF，失败自动回退软件）"
        : "已关闭硬件转码，使用软件编码 libx264";
    } else {
      // 失败时回读真实状态, 不让复选框停在未保存的值上
      const current = (await api.lanPlayStatus().catch(() => null)) ?? lanPlay.value;
      lanPlay.value = current;
      if (current && event.target) (event.target as HTMLInputElement).checked = current.hardwareTranscode === true;
    }
  } finally {
    lanBusy.value = false;
  }
}

async function toggleLanPlay(event: Event): Promise<void> {
  const input = event.target as HTMLInputElement;
  const enabled = input.checked;
  lanBusy.value = true;
  try {
    const next = await run(enabled ? "开启手机播放" : "关闭手机播放", () =>
      enabled ? api.lanPlayStart() : api.lanPlayStop(),
    );
    if (next) {
      lanPlay.value = next;
      // 受控 checkbox 的原生状态在点击时已翻转; 即使 running 前后都是 false,
      // 也要显式同步 DOM, 否则启动失败会看起来像"开关开着但服务没跑"。
      input.checked = next.running === true;
      if (next.error) {
        error.value = `手机播放启动失败: ${next.error}`;
        note.value = null;
      } else if (next.running) {
        note.value = "手机播放已开启";
      } else {
        note.value = "手机播放已关闭";
      }
    } else {
      // IPC 抛错时界面要回到真实状态, 不能留着一个勾不上的复选框。
      const current = (await api.lanPlayStatus().catch(() => null)) ?? lanPlay.value;
      lanPlay.value = current;
      input.checked = current?.running === true;
    }
  } finally {
    lanBusy.value = false;
  }
}

async function copyLanUrl(url: string): Promise<void> {
  try {
    await navigator.clipboard.writeText(url);
    note.value = "访问地址已复制";
  } catch {
    note.value = "复制失败，请手动选中地址复制";
  }
}

function openDataDir(): void {
  void api.openDataDir();
}

/** 测试 TMDB: 真发一次请求, 验 key + 语言 + 网络。 */
async function testTmdb(): Promise<void> {
  tmdbTest.value = null;
  try {
    tmdbTest.value = await api.tmdbTest();
  } catch (err) {
    tmdbTest.value = { ok: false, status: "ERROR", error: err instanceof Error ? err.message : String(err) };
  }
}

async function testLlm(): Promise<void> {
  llmTest.value = await run("测试 LLM", () => api.testLlm());
}

/**
 * 侧栏只该有一个主按钮。
 *
 * 顺序即优先级: 有待刮削就推刮削(它是把条目从"没元数据"变"有元数据"的动作),
 * 其次是翻译(元数据齐了才轮到它), 都没有才退回扫描。
 */
const primary = computed(() => {
  const scope = selected.value?.name ?? "全部库";
  if (selected.value && pendingTotal.value > 0) {
    return { id: "scrape" as const, label: `刮削 ${scope} (${pendingTotal.value})` };
  }
  const pending = info.value?.pendingTranslation ?? 0;
  if (info.value?.translate && pending > 0) {
    return { id: "translate" as const, label: `翻译待处理 (${pending})` };
  }
  return { id: "scan" as const, label: selected.value ? `扫描 «${scope}»` : `扫描全部 ${libraries.value.length} 个库` };
});

function runPrimary(): void {
  if (primary.value.id === "scrape") void doScrape();
  else if (primary.value.id === "translate") void translateAll();
  else void doScan();
}

async function testProxy(): Promise<void> {
  proxyTest.value = await run("测试代理", () => api.proxyTest());
}

async function testDmm(): Promise<void> {
  dmmTest.value = await run("测试 DMM", () => api.testDmm("SSIS-001"));
}
</script>

<template>
  <!-- 浏览器无/错 token: 给明确提示 (服务端数据路由仍 404); 桌面端 authState 恒为 ok -->
  <TokenGate
    v-if="authState !== 'ok'"
    :state="authState === 'missing' ? 'missing' : authState === 'invalid' ? 'invalid' : 'checking'"
    @submit="applyToken"
  />
  <template v-else>
  <AppTitleBar :busy="busy" :maximized="windowMaximized" />
  <main class="shell">
    <header class="top">
      <!-- 窄屏下侧栏变抽屉, 汉堡按钮是唯一入口; 宽屏不渲染 -->
      <button
        v-if="isNarrow"
        type="button"
        class="side-toggle"
        aria-label="打开媒体库侧栏"
        :aria-expanded="sideOpen"
        @click="sideOpen = !sideOpen"
      >
        ☰
      </button>
      <!-- 品牌名在标题栏上, 这里只留规模; 版本/引擎/schema 是排障信息, 挪到了设置页 -->
      <span v-if="info" class="meta">条目 {{ info.items.toLocaleString() }} · 文件 {{ info.mediaFiles.toLocaleString() }}</span>
    </header>

    <div v-if="info?.fixturesDir" class="banner">
      离线样本模式：刮削只走 fixture 源（{{ info.fixturesDir }}），不会访问真实站点。去掉 <code>KURA_FIXTURE_DIR</code> 重启即为真实刮削。
    </div>

    <div class="body">
      <aside class="side" :class="{ open: sideOpen }">
        <div class="side-head">
          <span>媒体库</span>
          <span class="side-head-btns">
            <button
              v-if="isNarrow"
              class="ghost side-close"
              type="button"
              aria-label="收起侧栏"
              title="收起侧栏"
              @click="sideOpen = false"
            >
              ✕
            </button>
            <button
              class="ghost"
              type="button"
              aria-label="添加媒体库"
              title="添加媒体库"
              :disabled="busy"
              @click="libMenu = !libMenu"
            >
              +
            </button>
          </span>
          <!-- 域决定识别方式、来源与模板, 建库时落定就改不了, 所以必须先选 -->
          <div v-if="libMenu" class="lib-menu" role="menu">
            <button type="button" role="menuitem" @click="addLibrary('av')">
              <strong>番号制</strong>
              <small>番号识别 · DMM/JavBus/JavDB</small>
            </button>
            <button type="button" role="menuitem" @click="addLibrary('video')">
              <strong>影视</strong>
              <small>TMDB · 剧集按季分集, 电影一个文件一部 (可以混着放)</small>
            </button>
          </div>
        </div>
        <ul class="libs" :class="{ 'is-dragging': dragId !== null }">
          <!-- 「全部库」不是真库, 只是把范围放宽: 扫描会挨个跑 -->
          <li :class="{ active: selectedId === null }">
            <button type="button" class="lib" @click="selectedId = null; sideOpen = false; onScopeChange()">
              <strong>全部库</strong>
              <small>{{ libraries.length }} 个媒体库 · {{ info?.items ?? 0 }} 条</small>
            </button>
          </li>
          <li
            v-for="(library, index) in libraries"
            :key="library.id"
            :data-library-id="library.id"
            :style="libRowStyle(index)"
            :class="{ active: library.id === selectedId, dragging: dragId === library.id, 'drop-here': dragId !== null && dragOverId === library.id && dragId !== library.id }"
            @pointerdown="onLibPointerDown($event, library.id)"
          >
            <!-- 改名: 就地一条输入 + 显式的保存/取消。不用 blur 提交 ——
                 点保存时 blur 会先触发一次, 结果是"保存成功但界面报错" -->
            <form v-if="renamingId === library.id" class="lib-edit" @submit.prevent="commitRename(library)">
              <div class="lib-edit-row">
                <input
                  :ref="bindRenameInput"
                  v-model="renameDraft"
                  type="text"
                  aria-label="媒体库名称"
                  @keyup.esc="cancelRename"
                />
                <button type="submit" class="lib-edit-ok" title="保存" aria-label="保存名称">✓</button>
                <button type="button" title="取消" aria-label="取消改名" @click="cancelRename">✕</button>
              </div>
              <!-- 只索引库在待办页看不到整理入口, 这里必须有地方能改回来 -->
              <label
                class="check lib-edit-check"
                title="允许整理会移动文件、改名、写 NFO；不勾选 = 只索引"
              >
                <input v-model="renameOrganizeDraft" type="checkbox" :disabled="busy" />
                <span>允许整理 <small class="muted">(会移动/改名/写 NFO；不勾选 = 只索引)</small></span>
              </label>
            </form>
            <!-- 删库只删索引, 这句话必须让人看见 —— 否则没人敢点 -->
            <div v-else-if="removingId === library.id" class="lib-confirm">
              <p>
                删除「{{ library.name }}」的索引？
                <span class="muted">磁盘上的文件不会被删除。</span>
              </p>
              <div class="lib-confirm-actions">
                <button type="button" class="danger" @click="removeLibrary(library)">删除索引</button>
                <button type="button" @click="removingId = null">取消</button>
              </div>
            </div>
            <div v-else class="lib-row">
              <button type="button" class="lib" @click="selectLibrary(library.id)">
                <strong>
                  {{ library.name }}
                  <span v-if="library.domain === 'video'" class="badge accent">影视</span>
                </strong>
                <!-- 「只索引」放第二行: 第一行留给名字, 悬停时的动作按钮会盖住行尾,
                     角标放第一行会被切成半个空胶囊 -->
                <small v-if="showRoot(library) || library.rootMissing" :title="library.root">
                  <span v-if="library.rootMissing" class="badge warn" :title="`目录现在打不开: ${library.root}`">盘不在</span>
                  <span v-else-if="library.organizeEnabled === false" class="badge">只索引</span>
                  {{ library.root }}
                </small>
              </button>
              <!-- 悬停/键盘聚焦才出现: 常驻两个图标会让整列看起来像工具栏 -->
              <div class="lib-actions">
                <button type="button" title="改名" aria-label="重命名媒体库" @click.stop="startRename(library)">✎</button>
                <button
                  type="button"
                  class="danger-action"
                  title="删除这个库（只删索引）"
                  aria-label="删除媒体库"
                  @click.stop="removingId = library.id"
                >
                  ✕
                </button>
              </div>
            </div>
          </li>
          <li v-if="libraries.length === 0" class="muted">还没有媒体库</li>
        </ul>

        <div class="actions">
          <!-- 主按钮按当前状态推导: 每屏一个视觉中心, 其余收进"更多" -->
          <button
            type="button"
            class="primary"
            :disabled="busy || libraries.length === 0"
            :title="selected ? `只作用于「${selected.name}」` : '按顺序扫描全部媒体库'"
            @click="runPrimary"
          >
            {{ primary.label }}
          </button>
          <!-- 只留和"这个库"有关的动作; 批处理与写磁盘的动作各归各的页面 -->
          <div class="more">
            <button
              type="button"
              :disabled="libraries.length === 0"
              :aria-expanded="moreOpen"
              title="库级动作 (Ctrl K 里能搜到全部动作)"
              @click="moreOpen = !moreOpen"
            >
              ⋯ 更多<span class="spacer" /><kbd>Ctrl K</kbd>
            </button>
            <div v-if="moreOpen" class="more-menu">
              <button type="button" :disabled="busy || !selected" @click="moreOpen = false; doScan()">扫描</button>
              <button
                type="button"
                :disabled="busy || !selected"
                title="跳过「一次移除过多文件」的安全阀。盘没挂全时别用"
                @click="moreOpen = false; forceScan()"
              >
                强制扫描
              </button>
              <button type="button" :disabled="busy || !selected" @click="repairPaths">
                修复索引路径
              </button>
              <button type="button" :disabled="busy || !selected" @click="moreOpen = false; openPlan()">
                整理预览
              </button>
              <button type="button" :disabled="busy || !selected" @click="moreOpen = false; startRename(selected!)">
                重命名这个库
              </button>
              <button
                type="button"
                class="danger-action"
                :disabled="busy || !selected"
                @click="moreOpen = false; removingId = selected!.id"
              >
                删除这个库 (只删索引)
              </button>
            </div>
          </div>
          <!-- 网页版 (Docker / HTTP) 专属入口: 新标签页打开手机远程播放页 /lan (带当前 token) -->
          <a
            v-if="remotePlayUrl"
            class="remote-play"
            :href="remotePlayUrl"
            target="_blank"
            rel="noopener"
            title="打开远程播放页（/lan）"
          >
            远程播放 ↗
          </a>
        </div>

        <p v-if="info" class="sources">
          来源:
          <span v-for="source in info.sources" :key="source.id" :class="source.status">
            {{ source.id }}({{ source.status === "ready" ? "可用" : source.status === "missing-config" ? "未配置" : "待实现" }})
          </span>
        </p>
      </aside>
      <!-- 窄屏抽屉打开时的遮罩: 点一下收起 (宽屏不渲染) -->
      <div v-if="isNarrow && sideOpen" class="side-scrim" aria-hidden="true" @click="sideOpen = false" />

      <section class="main">
        <nav class="tabs">
          <!--
            左半区独立成横向滚动条: 详情 tab 可多开, 再多也只能滚 tab 条,
            不能把右边的「搜索 / 动作」和设置齿轮挤出窗口。
          -->
          <div ref="tabStripEl" class="tab-strip">
            <button
              type="button"
              :class="{ on: tab === 'todo' }"
              @click="tab = 'todo'"
              @contextmenu="openFixedTabMenu($event, 'todo')"
            >
              待办
            </button>
            <button
              type="button"
              :class="{ on: tab === 'items' }"
              @click="tab = 'items'"
              @contextmenu="openFixedTabMenu($event, 'items')"
            >
              条目
            </button>
            <button
              type="button"
              :class="{ on: tab === 'tasks' }"
              @click="tab = 'tasks'"
              @contextmenu="openFixedTabMenu($event, 'tasks')"
            >
              任务
            </button>
            <!-- 从待办进去过的页面留在这里, 切到别处也能点回来 -->
            <span
              v-for="view in openViews"
              :key="view"
              class="tab-pair"
              @contextmenu="openViewTabMenu($event, view)"
              @mousedown.middle.prevent="closeView(view)"
            >
              <button type="button" :class="{ on: tab === view }" @click="tab = view">{{ viewLabel(view) }}</button>
              <button
                type="button"
                class="tab-close"
                :aria-label="`关闭 ${viewLabel(view)}`"
                :title="`关闭「${viewLabel(view)}」`"
                @click="closeView(view)"
              >
                ×
              </button>
            </span>
            <!-- 打开的条目详情: 可多开, 每个自带 ×; 关掉才丢状态 -->
            <span
              v-for="key in detailTabs"
              :key="key"
              class="tab-pair detail-tab-pair"
              @contextmenu="openDetailTabMenu($event, key)"
              @mousedown.middle.prevent="closeDetailTab(key)"
            >
              <button
                type="button"
                :class="{ on: tab === detailTabId(key) }"
                :title="detailTabTitle(key)"
                @click="activateDetailTab(key)"
              >
                {{ detailTabTitle(key) }}
              </button>
              <button
                type="button"
                class="tab-close"
                :aria-label="`关闭 ${detailTabTitle(key)}`"
                :title="`关闭「${detailTabTitle(key)}」`"
                @click="closeDetailTab(key)"
              >
                ×
              </button>
            </span>
          </div>
          <span class="spacer" />
          <span v-if="progress" class="progress">
            {{ progress.index }}/{{ progress.total || "?" }} · {{ progress.key }}
          </span>
          <button v-if="progress" type="button" class="danger" @click="cancelScrape">停止</button>
          <span v-else-if="translateProgress" class="muted" :class="{ fail: translateProgress.error }">
            翻译 {{ translateProgress.index }}/{{ translateProgress.total }} · {{ translateProgress.key }}
            <template v-if="translateProgress.error"> ✗ {{ translateProgress.error }}</template>
          </span>
          <span v-else-if="busy" class="muted">进行中…</span>
          <button type="button" class="search-trigger" title="搜索条目、执行动作 (Ctrl K)" @click="openPalette()">
            搜索 / 动作 <kbd>Ctrl K</kbd>
          </button>
          <button
            type="button"
            class="tab-icon"
            :class="{ on: tab === 'settings' }"
            aria-label="设置"
            title="设置"
            @click="tab = 'settings'"
            @contextmenu="openFixedTabMenu($event, 'settings')"
          >
            ⚙
          </button>
        </nav>

        <!-- tab 右键菜单: 只做标签页管理, 跟随鼠标在窗口内弹出 -->
        <div
          v-if="tabMenu"
          class="tab-menu"
          role="menu"
          :style="{ left: `${tabMenu.x}px`, top: `${tabMenu.y}px` }"
          @contextmenu.prevent
        >
          <button
            v-for="item in tabMenuItems"
            :key="item.id"
            type="button"
            role="menuitem"
            @click="runTabMenuItem(item)"
          >
            {{ item.label }}
          </button>
        </div>

        <p v-if="error" class="error">{{ error }}</p>
        <div v-if="errors.length" class="banner error">
          <strong>出错了</strong>
          <ul>
            <li v-for="(message, index) in errors" :key="index">{{ message }}</li>
          </ul>
        </div>
        <p v-else-if="note" class="note">{{ note }}</p>

        <!-- 刮削/扫描之后的一致性提醒: 不自动写盘, 但必须把人顶到那一步 -->
        <div v-if="nfoHint > 0 && !busy" class="nfo-hint">
          <span>有 {{ nfoHint }} 个条目的 NFO 还没和库对齐 —— Emby / Jellyfin 读的是文件, 不是这里。</span>
          <button type="button" class="chip" @click="writeNfoFiles()">同步 NFO</button>
          <button type="button" class="ghost" aria-label="忽略提示" title="忽略" @click="nfoHint = 0">×</button>
        </div>

        <!-- 条目 -->
        <!-- 待办: 动作按天然顺序排, 每行自带"还剩多少" -->
        <div v-if="tab === 'todo'" class="pane todo-pane">
          <h2 class="pane-title">待办</h2>
          <p class="muted pane-sub">
            从上往下点就行 —— 「现在还剩多少」, 不是历史累计。整理 / NFO / 空目录三行只
            告诉你有没活 (数一遍要遍历整个库), 准确数量点进去的预览里给。
            <span v-if="selected" class="muted">当前范围: {{ selected.name }}</span>
            <span v-else class="muted">当前范围: 全部库</span>
          </p>

          <div v-if="!todoCounts" class="muted">正在数…</div>
          <ul v-else class="todo-list">
            <li v-for="row in todoRows" :key="row.key" class="todo-row" :class="{ next: row.next }">
              <span class="todo-step mono">{{ row.step }}</span>
              <div class="todo-what">
                <b>
                  {{ row.label }}
                  <span v-if="row.tag" class="todo-tag" :class="{ write: row.tag === '写磁盘' }">{{ row.tag }}</span>
                  <span v-if="row.next" class="todo-next">建议先做</span>
                </b>
                <small>{{ row.desc }}</small>
              </div>
              <div class="todo-num mono">
                <!-- 便宜的行给数字; 贵的那三行只给三态 —— 计数要遍历完, 见 todoRows 的注释 -->
                <template v-if="row.flag !== undefined">
                  <span v-if="row.flag === 'todo'" class="todo-flag">有待办</span>
                  <span v-else-if="row.flag === 'clear'" class="todo-clear">已清空</span>
                  <template v-else>…</template>
                </template>
                <template v-else-if="row.count !== null">{{ row.count.toLocaleString("zh-CN") }}</template>
                <template v-else-if="todoLoading || todoCounts === null">…</template>
                <template v-else>—</template>
                <small v-if="row.unit">{{ row.unit }}</small>
              </div>
              <div class="todo-act">
                <button type="button" :disabled="busy || row.disabled" @click="row.go()">{{ row.action }}</button>
              </div>
            </li>
          </ul>

          <p class="muted pane-foot">
            扫描是秒级动作, 不记任务; 其余都会出现在「任务」里, 跑到一半能停。<br />
            库级动作 (强制扫描 / 修复索引路径 / 改名 / 删除) 在「⋯ 更多」里;
            修正内容类型在「条目」页, 同步 NFO 与清理空目录在「整理预览」页, 都能用 <kbd>Ctrl K</kbd> 搜到。
          </p>
        </div>

        <div v-else-if="tab === 'items' || isDetailTab" class="pane" :class="isDetailTab ? 'detail-pane' : 'items'">
          <!--
            详情是 tab 条上的独立 tab (可多开/关闭), 不替换条目列表:
            切去详情再切回来, 筛选 / 搜索词 / 页码 / list|wall / 多选都还在 ref 里,
            滚动位置由 rememberListScroll + watch(tab) 放回。
          -->
          <article v-if="isDetailTab && detail" class="detail-page" aria-label="条目详情">
            <!--
              详情头图 (banner): 占满详情页宽度的宽幅图。背景优先用完整展开图 (panoramaUrl),
              没有就退回竖版封面并模糊处理, 都没有就是纯色渐变头部 —— 不出现破图/空块。
              底部渐隐到页面底色, 文字压在左侧暗部上, 保证对比度。
            -->
            <header
              class="detail-banner"
              :class="{
                'is-cover-fallback': !detailHasPanorama && Boolean(detailCoverUrl),
                'is-plain': !detailBannerUrl,
              }"
            >
              <div class="detail-banner-art" aria-hidden="true">
                <img v-if="detailBannerUrl" class="detail-banner-img" :src="detailBannerUrl" alt="" />
                <span class="detail-banner-scrim" />
              </div>
              <div class="detail-banner-top">
                <button
                  ref="detailBackEl"
                  type="button"
                  class="detail-back"
                  title="返回条目 tab (Esc)"
                  @click="backToItems()"
                >
                  <span class="detail-back-arrow" aria-hidden="true">←</span>
                  <span>返回条目</span>
                </button>
                <span class="spacer" />
                <div class="detail-actions">
                  <div class="reveal-wrap">
                    <button v-if="canReveal" type="button" class="detail-action" title="在资源管理器里打开这个文件" @click="revealItem">
                      打开位置
                    </button>
                    <!-- 多个目录时列出来让人自己选: 第一季和第二季在不同文件夹里 -->
                    <div v-if="revealDirs" class="reveal-menu" role="menu">
                      <p class="muted">这一部在 {{ revealDirs.length }} 个文件夹里:</p>
                      <button v-for="entry in revealDirs" :key="entry.dir" type="button" role="menuitem" @click="revealDir(entry.dir)">
                        <strong class="mono">{{ entry.dir }}</strong>
                        <small class="muted">{{ entry.files }} 个文件</small>
                      </button>
                      <button type="button" class="ghost" @click="revealDirs = null">取消</button>
                    </div>
                  </div>
                  <!-- 影视条目的动作都在头图上: 集列表里只管看季/集, 不再塞一排按钮 -->
                  <template v-if="detail.domain && detail.domain !== 'av'">
                    <button type="button" class="detail-action" :disabled="busy || rescraping" @click="rescrapeShow">
                      {{ rescraping ? "刮削中…" : "重新刮削" }}
                    </button>
                    <button type="button" class="detail-action" :disabled="busy" @click="openRebindDialog">改绑</button>
                    <button
                      v-if="detail.domain === 'movie' && detail.key.startsWith('local:')"
                      type="button"
                      class="detail-action"
                      :disabled="busy"
                      title="同一部片被拆成两个条目(手动加的本地条目 + TMDB 条目)时, 把文件并过去; 只做电影"
                      @click="mergeCurrent"
                    >
                      合并到…
                    </button>
                    <template v-if="!unbindConfirm">
                      <button
                        type="button"
                        class="detail-action danger-ghost"
                        :disabled="busy"
                        title="把这个条目名下的文件退回未识别; 磁盘文件不动, 但刮削结果会跟着条目一起删"
                        @click="unbindConfirm = true"
                      >
                        解绑
                      </button>
                    </template>
                    <template v-else>
                      <span class="warn unbind-warn">文件退回未识别, 刮削结果会删掉。确认?</span>
                      <button type="button" class="detail-action danger" :disabled="busy" @click="unbindCurrent">确认解绑</button>
                      <button type="button" class="detail-action" :disabled="busy" @click="unbindConfirm = false">取消</button>
                    </template>
                    <button
                      type="button"
                      class="detail-action"
                      :disabled="busy || !episodeView || episodeView.stats.declared === 0"
                      title="按播出顺序把文件摊到各季（合集包常见 001…165 这种跨季连续编号）"
                      @click="spreadSeasons"
                    >
                      摊到各季
                    </button>
                  </template>
                </div>
              </div>
              <div class="detail-banner-foot">
                <div class="detail-ident">
                  <h2 class="detail-number mono">{{ detail.number }}</h2>
                  <span v-if="detail.contentType" class="badge accent">{{ TYPE_LABEL[detail.contentType] ?? detail.contentType }}</span>
                  <span v-if="detail.cracked" class="badge cracked-badge" title="破解版: 原始文件名里带 无码/破解/U/UC/LTX 这类关键字">破解</span>
                  <span v-if="detail.favoritedAt" class="badge">★ 收藏</span>
                  <span
                    v-if="detail.episodeStats"
                    class="badge ep-badge"
                    :class="{ warn: detail.episodeStats.declared > 0 && detail.episodeStats.bound < detail.episodeStats.declared }"
                    :title="detail.episodeStats.declared > 0
                      ? `盘上 ${detail.episodeStats.bound} 集 / 声明 ${detail.episodeStats.declared} 集`
                      : `盘上 ${detail.episodeStats.bound} 集（来源没声明集数）`"
                  >
                    {{ detail.episodeStats.bound }}<template v-if="detail.episodeStats.declared > 0">/{{ detail.episodeStats.declared }}</template> 集
                  </span>
                </div>
                <!-- 标题: 编号之外的第一眼信息; 字段表里仍留「标题」行 (锁定/来源仍在那边) -->
                <p class="detail-banner-title" :class="{ muted: !detail.title }">{{ displayTitle(detail) }}</p>
              </div>
            </header>
            <p v-if="scrapedNote" class="detail-note muted">{{ scrapedNote }}</p>

            <div class="detail-body">
              <!-- 左栏: 竖版封面小海报卡。banner 已经拿走了「大图」的位置, 这里保留能看的竖版封面 + 放大。 -->
              <aside class="detail-visual" aria-label="封面">
                <div v-if="detailCoverUrl" class="detail-cover detail-poster">
                  <button
                    type="button"
                    class="cover-zoom"
                    :aria-label="`放大 ${detail.number} 的封面`"
                    title="查看大图"
                    @click="zoom = detailCoverUrl"
                  >
                    <img :src="detailCoverUrl ?? undefined" :alt="`${detail.number} 封面`" />
                  </button>
                </div>
                <div v-else class="detail-cover detail-poster detail-cover-blank">
                  <span class="cover-blank-initial" aria-hidden="true">{{ posterInitial(detail) }}</span>
                  <span class="muted">还没有封面</span>
                </div>
                <!-- 完整展开图在 banner 里, 小图看不清细节: 给一个能放大看原图的入口 -->
                <button
                  v-if="detailPanoramaUrl"
                  type="button"
                  class="detail-mini-action"
                  title="打开完整展开图大图 (只在这里看, 不改海报与整理结果)"
                  @click="zoom = detailPanoramaUrl"
                >
                  看完整展开图
                </button>
              </aside>

              <!-- 右栏: 字段 -->
              <div class="detail-info">
                <!-- 本地条目: 没有来源, 字段全靠人填。不说清楚的话"重新刮削"会像个 bug -->
                <div v-if="detail.contentType === 'ugc'" class="detail-local">
                  <span class="badge accent">UGC（本地）</span>
                  <span class="muted">手动加入的条目：没有任何来源可刮，整理也不会动它。标题/简介请自己填。</span>
                </div>
                <!-- 类型决定刮削路由与整理目录, 所以做成显式可改: 判错时人得能修。
                     影视条目没有内容类型(域决定一切), 所以这一行对它们不显示 -->
                <div v-if="!detail.domain || detail.domain === 'av'" class="detail-type">
                  <span class="muted">类型</span>
                  <select
                    :value="detail.contentType"
                    aria-label="内容类型"
                    @change="retypeOne(detail!.key, ($event.target as HTMLSelectElement).value)"
                  >
                    <option v-for="(label, value) in AV_TYPE_LABEL" :key="value" :value="value">{{ label }}</option>
                  </select>
                  <span class="muted hint">改了会换刮削来源</span>
                </div>

                <ul class="detail-fields">
                  <li
                    v-for="field in FIELDS"
                    :key="field"
                    v-show="(IMAGE_FIELDS.includes(field) || fieldValue(detail, field)) && !LIST_FIELDS.includes(field)"
                  >
                    <span class="label">{{ FIELD_LABEL[field] }}</span>
                    <template v-if="IMAGE_FIELDS.includes(field)">
                      <span class="value" :title="fieldValue(detail, field)">
                        <template v-if="detailCoverUrl">已缓存 ✓</template>
                        <button
                          v-else
                          type="button"
                          class="chip"
                          :disabled="busy"
                          title="从来源下载这一张图, 并复制到视频旁边"
                          @click="fetchOneImage(detail!.key)"
                        >
                          未缓存 · 下载
                        </button>
                      </span>
                    </template>
                    <!-- 可筛字段用 button 而不是可点的 span: 键盘能 Tab 到、Enter 能触发 -->
                    <button
                      v-else-if="FILTERABLE_SINGLE.includes(field)"
                      type="button"
                      class="value link"
                      :title="`只看 ${fieldValue(detail, field)}`"
                      @click="filterFromDetail(field as FilterKey, fieldValue(detail, field))"
                    >
                      {{ fieldValue(detail, field) }}
                    </button>
                    <span v-else class="value">{{ fieldValue(detail, field) }}</span>
                    <button
                      class="pin"
                      type="button"
                      :class="{ on: detail.pinned.includes(field) }"
                      :title="detail.pinned.includes(field) ? '已锁定: 重新刮削不覆盖' : '点击锁定'"
                      :aria-label="detail.pinned.includes(field) ? `解锁${FIELD_LABEL[field]}` : `锁定${FIELD_LABEL[field]}`"
                      :aria-pressed="detail.pinned.includes(field)"
                      @click="togglePin(field)"
                    >
                      {{ detail.pinned.includes(field) ? "🔒" : "🔓" }}
                    </button>
                    <span class="from" :title="`字段来源: ${detail.fieldSources?.[field] ?? '未知'}`">
                      {{ detail.fieldSources?.[field] ?? "" }}
                    </span>
                  </li>
                </ul>

                <div v-for="field in ['actors', 'directors', 'tags'] as const" :key="field" class="detail-chips">
                  <span class="muted chip-label">{{ FIELD_LABEL[field] }}</span>
                  <template v-if="detail[field]?.length">
                    <button
                      v-for="value in detail[field]"
                      :key="value"
                      type="button"
                      class="chip"
                      :title="`只看这个${FIELD_LABEL[field]}`"
                      @click="filterFromDetail(field === 'actors' ? 'actor' : field === 'directors' ? 'director' : 'tag', value)"
                    >
                      {{ value }}
                    </button>
                  </template>
                  <span v-else class="muted">—</span>
                </div>
                <p class="muted hint detail-hint">锁定后重新刮削不会覆盖该字段。点片商/厂牌/系列/演员/导演/标签可以筛出同类条目。</p>
              </div>

              <!-- 影视: 季/集。跨满两栏放列表, 长剧集也不会把右栏挤成面条 -->
              <section v-if="detail.domain && detail.domain !== 'av'" class="detail-episodes">
                <header class="episodes-head">
                  <h3>季 / 集</h3>
                  <span v-if="episodeView" class="muted">
                    盘上 {{ episodeView.stats.bound }} / 声明 {{ episodeView.stats.declared }}
                    <span v-if="episodeView.stats.declared > episodeView.stats.bound" class="warn">
                      · 缺 {{ episodeView.stats.declared - episodeView.stats.bound }}
                    </span>
                  </span>
                </header>
                <!-- 同一部剧拆成多个目录时, 各目录可能是不同季 (仁医 / 仁医2) -->
                <div v-if="itemDirs.length > 1" class="item-dirs">
                  <p class="season-title">来源文件夹</p>
                  <div v-for="dir in itemDirs" :key="dir.dir" class="item-dir">
                    <span class="mono" :title="dir.dir">{{ dir.dir.split(/[\\/]/).pop() }}</span>
                    <span class="muted">
                      {{ dir.files }} 个文件
                      <template v-if="dir.episodeFrom !== null"> · 第 {{ dir.episodeFrom }}–{{ dir.episodeTo }} 集</template>
                      · 第 {{ dir.season ?? "?" }} 季
                    </span>
                    <input
                      v-model="seasonDraft[dir.dir]"
                      type="number"
                      min="0"
                      :placeholder="String(dir.season ?? 1)"
                      :aria-label="`把 ${dir.dir} 改成第几季`"
                    />
                    <button type="button" :disabled="!seasonDraft[dir.dir]" @click="applyDirSeason(dir.dir)">改季</button>
                    <button v-if="canReveal" type="button" @click="reveal(dir.dir)">打开</button>
                  </div>
                  <p class="muted hint">
                    两个文件夹都指向同一部剧时（例如第一季和第二季），把其中一个改成第 2 季，否则两季的集号会撞在第一季上。
                  </p>
                </div>

                <p v-if="undeclaredCount > 0" class="warn">
                  盘上有 {{ undeclaredCount }} 集不在来源的集列表里（集号可能对不上，点「摊到各季」按播出顺序重排）
                </p>
                <p v-if="!episodeView || episodeView.episodes.length === 0" class="muted">
                  还没有集信息。点「重新刮削」从 TMDB 拉一次。
                </p>
                <div class="season-groups">
                  <section v-for="group in seasonGroups" :key="group.season" class="season-group">
                    <p class="season-title">第 {{ group.season }} 季 · {{ group.episodes.length }} 集</p>
                    <ul>
                      <li v-for="episode in group.episodes" :key="`${episode.season}-${episode.episode}`" :class="{ missing: !episode.hasFile }">
                        <span class="ep mono">E{{ String(episode.episode).padStart(2, "0") }}</span>
                        <span class="ep-title">{{ episode.title || "（无集名）" }}</span>
                        <span v-if="episode.undeclared" class="warn" title="来源的集列表里没有这一集">集号对不上</span>
                        <span v-else-if="!episode.hasFile" class="warn">盘上没有</span>
                      </li>
                    </ul>
                  </section>
                </div>
              </section>
            </div>
          </article>

          <p v-else-if="isDetailTab" class="muted detail-loading">正在读取条目…</p>

          <template v-else>
          <!-- 一条挤不下: 筛选一行, 翻页与批量动作一行, 免得文字被压成竖排 -->
          <div class="toolbar">
            <div class="toolbar-row">
              <!--
                全选 = **本页**全选, 与已选的那批合并(以前是覆盖, 所以翻页一点就丢)。
                「全选全部 N 条」才是不分页的那种, 只对多页的筛选结果出现。
              -->
              <label class="check" :title="`勾上当前这一页 (${items.length} 条), 其他页已选的不受影响`">
                <input
                  type="checkbox"
                  :checked="pageAllPicked"
                  :indeterminate.prop="pageSomePicked"
                  @change="toggleAll"
                />
                本页全选
              </label>
              <span class="muted nowrap">已选 {{ picked.length }}</span>
              <button v-if="picked.length > 0" type="button" class="link" @click="clearPicked">清空</button>
              <button
                v-if="itemTotal > items.length && picked.length < itemTotal"
                type="button"
                class="link"
                :title="`把当前筛选出来的全部 ${itemTotal} 条都选上(不分页)`"
                @click="pickAllMatching"
              >
                全选全部 {{ itemTotal }} 条
              </button>
              <span class="spacer" />
              <!--
                所有条件都收进这个抽屉: 以前只有 4 个 chip + 一个搜索框, 演员/片商/厂牌/
                系列/导演/标签 这些根本没法筛 —— 只能先在详情里点一下(那是"先找到一条").
              -->
              <button
                type="button"
                class="filter-trigger"
                :class="{ open: filterDrawer }"
                :aria-expanded="filterDrawer"
                :title="`所有筛选条件 (类型 / 刮削状态 / 标记 / 标签 / 演员 / 片商 / 厂牌 / 系列 / 导演)`"
                @click="toggleFilterDrawer()"
              >
                筛选
                <span v-if="activeFilterCount > 0" class="count">{{ activeFilterCount }}</span>
              </button>
              <input
                v-model="searchDraft"
                class="search"
                type="search"
                placeholder="搜番号 / 标题 / 演员 / 标签…"
                @input="onSearchInput"
                @keyup.enter="applySearch"
                @search="applySearch"
              />
              <!--
                视图切换放在筛选栏, 不放翻页行: 它决定的是「怎么看」,
                跟「第几页 / 批量动作」不是一类东西。
              -->
              <div class="view-switch" role="group" aria-label="呈现方式">
                <button
                  type="button"
                  :class="{ on: viewMode === 'list' }"
                  :aria-pressed="viewMode === 'list'"
                  title="列表: 看字段、批量操作"
                  @click="setViewMode('list')"
                >
                  ☰<span>列表</span>
                </button>
                <button
                  type="button"
                  :class="{ on: viewMode === 'wall' }"
                  :aria-pressed="viewMode === 'wall'"
                  title="海报墙: 浏览、找片"
                  @click="setViewMode('wall')"
                >
                  ▦<span>海报墙</span>
                </button>
              </div>
            </div>

            <div class="toolbar-row">
              <!-- 翻页是只读操作, 不该被长任务锁住: 刮削 200 条要十几分钟, 期间连看下一页都不行毫无道理 -->
              <button type="button" title="上一页" aria-label="上一页" :disabled="listBusy || page === 0" @click="goPage(page - 1)">‹</button>
              <input
                v-model="pageInput"
                class="page-input"
                type="text"
                inputmode="numeric"
                :title="`跳到第 1–${pageCount} 页`"
                @keyup.enter="jumpToPage"
                @blur="jumpToPage"
              />
              <span class="muted nowrap">/ {{ pageCount }}</span>
              <button type="button" title="下一页" aria-label="下一页" :disabled="listBusy || page >= pageCount - 1" @click="goPage(page + 1)">›</button>
              <span class="muted nowrap">
                共 {{ itemTotal }} 条 ·
                <button type="button" class="link" :class="{ on: filters.state === 'unscraped' }" @click="applyFilter('state', 'unscraped')">
                  可自动刮削 {{ pendingTotal }}
                </button>
                <template v-if="exhaustedTotal > 0">
                  · <button type="button" class="link warn" :class="{ on: filters.state === 'exhausted' }" @click="applyFilter('state', 'exhausted')">
                    需手动重试 {{ exhaustedTotal }}
                  </button>
                </template>
              </span>
              <span class="spacer" />
              <button type="button" :disabled="busy || picked.length === 0" @click="scrapePicked">
                刮削选中 ({{ picked.length }})
              </button>
              <button type="button" :disabled="busy || picked.length === 0" @click="postersPicked">
                下载图片 ({{ picked.length }})
              </button>
              <button type="button" :disabled="busy || picked.length === 0" @click="translateSelected">
                翻译选中 ({{ picked.length }})
              </button>
              <!-- 类型是**条目**的字段(而且只有番号制有这个概念), 所以它属于这一页 -->
              <button
                v-if="!isVideoMode"
                type="button"
                :disabled="busy"
                title="按当前解析器重新判定内容类型 (先列清单, 确认后才改)"
                @click="retypeDetect"
              >
                修正内容类型
              </button>
              <button v-if="translateProgress" type="button" class="danger" @click="cancelTranslate">停止翻译</button>
            </div>
          </div>

          <!-- 长任务的可视进度: 只有数字没有条, 用户无法判断"还剩多久" -->
          <div v-if="taskProgress" class="task-bar" role="progressbar" :aria-valuenow="taskPercent" aria-valuemin="0" aria-valuemax="100">
            <span class="task-bar-fill" :style="{ width: `${taskPercent}%` }" />
          </div>

          <p v-if="filters.state === 'exhausted'" class="muted exhausted-hint">
            这 {{ exhaustedTotal }} 条有元数据（多半是从 nfo 读来的），但从没联网刮成功过，已试满 {{ 3 }} 次。
            勾选后点「刮削选中」可以再试一次；网络拿到值会覆盖 nfo 带来的旧值。
          </p>

          <!-- 已选条件: 每条都是一个可点的条件, 点一下取消; 右侧是"共 N 条" -->
          <div v-if="filterChips.length > 0" class="picked-row">
            <span class="picked-label">已选</span>
            <button
              v-for="chip in filterChips"
              :key="chip.id"
              type="button"
              class="cond"
              :title="`取消这个条件`"
              @click="chip.remove()"
            >
              <span class="cond-key">{{ chip.key }}</span>{{ chip.text }}<span class="cond-x">✕</span>
            </button>
            <button type="button" class="link" @click="clearFilters">清空</button>
            <span class="picked-total">共 {{ itemTotal }} 条</span>
          </div>

          <div class="split">
            <div class="list" ref="listEl" @scroll.passive="rememberListScroll">
              <!--
                海报墙。图来自 coverUrl (kura-res:// 自己下载的 / kura-file:// 库里现成的),
                两者都没有时才画占位 —— 占位不是「坏了」, 是「还没图」。
              -->
              <div v-if="viewMode === 'wall' && items.length > 0" class="poster-wall">
                <article
                  v-for="item in items"
                  :key="item.key"
                  class="poster-card"
                  :class="{ active: detailKey === item.key, picked: picked.includes(item.key) }"
                >
                  <button type="button" class="poster-open" :title="displayTitle(item)" @click="openDetail(item)">
                    <!-- 图 404 / 盘拔了也会回退到首字占位, 不再是裂图 -->
                    <CoverThumb
                      :src="imageUrl(item.coverUrl)"
                      :alt="displayTitle(item)"
                      :initial="posterInitial(item)"
                      img-class="poster-img"
                      blank-class="poster-blank"
                    />
                    <span class="poster-shade" aria-hidden="true" />
                    <!--
                      角标一列排在左上 (类型 / 破解 / 集数 / 锁); 右上角留给收藏星标,
                      两个角各管一件事。以前各个角标各自 absolute 摆位置, 破解和星标就撞在一起了。
                    -->
                    <span class="poster-badges">
                      <span v-if="item.contentType" class="poster-type type-badge">
                        {{ TYPE_LABEL[item.contentType] ?? item.contentType }}
                      </span>
                      <span
                        v-if="item.cracked"
                        class="poster-cracked"
                        title="破解版: 原始文件名里带 无码/破解/U/UC/LTX 这类关键字"
                      >
                        破解
                      </span>
                      <span
                        v-if="item.episodeStats"
                        class="poster-ep badge"
                        :class="{ warn: item.episodeStats.declared > 0 && item.episodeStats.bound < item.episodeStats.declared }"
                        :title="item.episodeStats.declared > 0
                          ? `盘上 ${item.episodeStats.bound} 集 / 声明 ${item.episodeStats.declared} 集`
                          : `盘上 ${item.episodeStats.bound} 集（来源没声明集数）`"
                      >
                        {{ item.episodeStats.bound }}<template v-if="item.episodeStats.declared > 0">/{{ item.episodeStats.declared }}</template>
                      </span>
                      <span v-if="item.pinned.length" class="poster-lock" aria-label="有锁定字段">🔒</span>
                    </span>
                    <span class="poster-caption">
                      <span class="poster-title">{{ displayTitle(item) }}</span>
                      <span class="poster-sub mono">{{ item.number }}</span>
                    </span>
                  </button>
                  <!-- 勾选只在 hover / 已选时出现: 常驻会把海报盖花, 而海报墙的主要动作是浏览 -->
                  <label class="poster-pick" :title="`选中 ${displayTitle(item)}`">
                    <input type="checkbox" :checked="picked.includes(item.key)" @change="toggle(item.key)" />
                  </label>
                  <!-- 星标常驻: 收藏是“我挑过的”的标记, 靠 hover 才出现等于没有 -->
                  <button
                    type="button"
                    class="poster-fav"
                    :class="{ on: item.favoritedAt }"
                    :aria-pressed="Boolean(item.favoritedAt)"
                    :title="item.favoritedAt ? '取消收藏' : '收藏'"
                    @click.stop.prevent="toggleFavorite(item)"
                  >
                    {{ item.favoritedAt ? "★" : "☆" }}
                  </button>
                </article>
              </div>

              <table v-if="viewMode === 'list' && items.length > 0" class="items-table">
                <thead>
                  <tr>
                    <th class="pick" />
                    <th class="cover-col">封面</th>
                    <th
                      v-for="column in [
                        { field: 'number', label: '番号' },
                        { field: 'title', label: '标题' },
                        { field: 'studio', label: '片商' },
                      ] as const"
                      :key="column.field"
                      :aria-sort="sortState(column.field)"
                    >
                      <button type="button" class="sort" @click="toggleSort(column.field)">
                        {{ column.label }}
                        <span class="sort-arrow" aria-hidden="true">{{
                          sortState(column.field) === "ascending" ? "↑" : sortState(column.field) === "descending" ? "↓" : ""
                        }}</span>
                      </button>
                    </th>
                    <th>演员</th>
                  </tr>
                </thead>
                <tbody>
                  <tr
                    v-for="item in items"
                    :key="item.key"
                    :class="{ active: detailKey === item.key }"
                    @click="openDetail(item)"
                  >
                    <td class="pick" @click.stop>
                      <input
                        type="checkbox"
                        :checked="picked.includes(item.key)"
                        @change="toggle(item.key)"
                      />
                    </td>
                    <!-- 封面缩略图: 找片时先看图认片; 点击事件冒泡到整行打开详情, 不嵌套按钮 -->
                    <td class="cover-cell">
                      <CoverThumb
                        :src="imageUrl(item.coverUrl)"
                        :alt="displayTitle(item)"
                        :initial="posterInitial(item)"
                        img-class="list-cover"
                        blank-class="list-cover list-cover-blank"
                      />
                    </td>
                    <td class="num-cell">
                      <button
                        type="button"
                        class="star"
                        :class="{ on: item.favoritedAt }"
                        :aria-pressed="Boolean(item.favoritedAt)"
                        :title="item.favoritedAt ? '取消收藏' : '收藏'"
                        @click.stop="toggleFavorite(item)"
                      >
                        {{ item.favoritedAt ? "★" : "☆" }}
                      </button>
                      <span class="mono">{{ item.number }}</span>
                      <span v-if="item.contentType" class="type-badge">
                        {{ TYPE_LABEL[item.contentType] ?? item.contentType }}
                      </span>
                      <span
                        v-if="item.cracked"
                        class="type-badge cracked-badge"
                        title="破解版: 原始文件名里带 无码/破解/U/UC/LTX 这类关键字"
                      >
                        破解
                      </span>
                      <span v-if="item.pinned.length" title="有锁定字段" aria-label="有锁定字段">🔒</span>
                    </td>
                    <td class="title-cell" :title="item.title ?? ''">
                      <div class="title-line">
                        <span class="title-text">{{ displayTitle(item) }}</span>
                        <!-- 影视条目: 盘上/声明集数。缺集不是错误, 只是信息 -->
                        <span
                          v-if="item.episodeStats"
                          class="badge ep-badge"
                          :class="{ warn: item.episodeStats.bound < item.episodeStats.declared }"
                          :title="`盘上 ${item.episodeStats.bound} 集 / 声明 ${item.episodeStats.declared} 集`"
                        >
                          {{ item.episodeStats.bound }}/{{ item.episodeStats.declared }}
                        </span>
                      </div>
                      <!-- 识别信息: 日期 / 时长 / 标签 / 原文标题, 缺的项不占位 -->
                      <div v-if="itemMetaLine(item)" class="title-meta" :title="itemMetaLine(item)">
                        {{ itemMetaLine(item) }}
                      </div>
                    </td>
                    <td>
                      <button v-if="item.studio" type="button" class="actor" :title="`只看 ${item.studio}`" @click="applyFilter('studio', item.studio!)">
                        {{ item.studio }}
                      </button>
                      <span v-else>—</span>
                    </td>
                    <td>
                      <template v-if="item.actors?.length">
                        <button
                          v-for="name in item.actors.slice(0, 3)"
                          :key="name"
                          type="button"
                          class="actor"
                          :title="`只看 ${name}`"
                          @click="applyFilter('actor', name)"
                        >
                          {{ name }}
                        </button>
                        <span v-if="item.actors.length > 3" class="muted">…</span>
                      </template>
                      <span v-else>—</span>
                    </td>
                  </tr>
                </tbody>
              </table>

              <!-- 空状态要给出"下一步该做什么", 只说"没有条目"等于把问题丢回给用户 -->
              <div v-if="items.length === 0 && (firstLoad || busy)" class="skeleton" aria-hidden="true">
                <span v-for="n in 8" :key="n" class="skeleton-row" :style="{ opacity: 1 - n * 0.06 }" />
                <p class="skeleton-hint">{{ busy ? "正在扫描…" : "正在读取条目…" }}</p>
              </div>
              <div v-else-if="items.length === 0" class="empty">
                <template v-if="hasFilters">
                  <p>没有符合当前筛选条件的条目。</p>
                  <button type="button" class="chip" @click="clearFilters">清空筛选</button>
                </template>
                <template v-else-if="libraries.length === 0">
                  <p>还没有媒体库。</p>
                  <button type="button" class="primary" :disabled="busy" @click="addLibrary('av')">添加媒体库</button>
                  <p class="hint">选一个存放影片的文件夹, Kura 会扫一遍并登记所有文件。</p>
                </template>
                <template v-else>
                  <p>这个库里还没有条目。</p>
                  <button type="button" class="primary" :disabled="busy || !selected" @click="doScan">扫描 «{{ selected?.name }}»</button>
                  <p class="hint">第一次扫描要遍历整棵目录树, 大库可能需要几分钟。</p>
                </template>
              </div>
            </div>
          </div>

          <!--
            筛选抽屉: 所有条件列在一处。
            以前工具栏只有 4 个 chip + 一个搜索框, 演员/片商/厂牌/系列/导演/标签 这些
            根本没法筛 —— 只能先在详情里点一下(那是"先找到一条才能筛同类")。
          -->
          <div v-if="filterDrawer" class="filter-scrim" @click="toggleFilterDrawer(false)"></div>
          <aside v-if="filterDrawer" class="filter-drawer" aria-label="筛选">
            <header class="drawer-head">
              <h2>筛选</h2>
              <button type="button" class="icon-btn" aria-label="关闭筛选" @click="toggleFilterDrawer(false)">✕</button>
            </header>
            <div ref="drawerBody" class="drawer-body" @scroll="rememberDrawerScroll">
              <section class="drawer-group">
                <div class="group-head"><h3>类型</h3><span class="hint">单选</span></div>
                <div class="chips">
                  <button
                    v-for="facet in facets?.type ?? []"
                    :key="facet.value"
                    type="button"
                    class="opt"
                    :class="{ on: filters.type === facet.value }"
                    @click="applyFilter('type', facet.value)"
                  >
                    {{ TYPE_LABEL[facet.value] ?? facet.value }}<span class="n">{{ facet.count }}</span>
                  </button>
                </div>
                <p v-if="facets && facets.type.length === 0" class="muted">还没有条目</p>
              </section>

              <section class="drawer-group">
                <div class="group-head"><h3>刮削状态</h3><span class="hint">单选</span></div>
                <div class="chips">
                  <button type="button" class="opt" :class="{ on: filters.state === 'unscraped' }" @click="applyFilter('state', 'unscraped')">
                    未刮削<span class="n">{{ facets?.unscraped ?? pendingTotal }}</span>
                  </button>
                  <button type="button" class="opt" :class="{ on: filters.state === 'scraped' }" @click="applyFilter('state', 'scraped')">
                    已刮削<span class="n">{{ facets?.scraped ?? 0 }}</span>
                  </button>
                  <button type="button" class="opt" :class="{ on: filters.state === 'exhausted' }" @click="applyFilter('state', 'exhausted')">
                    已达上限<span class="n">{{ facets?.exhausted ?? exhaustedTotal }}</span>
                  </button>
                </div>
              </section>

              <section class="drawer-group">
                <div class="group-head"><h3>标记</h3><span class="hint">可叠加</span></div>
                <div class="chips">
                  <button type="button" class="opt" :class="{ on: onlyFavorites }" @click="toggleFavoritesOnly()">
                    ★ 收藏<span class="n">{{ facets?.favorites ?? favoritesTotal }}</span>
                  </button>
                  <button type="button" class="opt" :class="{ on: onlyMissing }" @click="toggleMissingOnly()">
                    缺封面<span class="n">{{ facets?.missingPoster ?? missingTotal }}</span>
                  </button>
                  <button type="button" class="opt" :class="{ on: onlyCracked }" @click="toggleCrackedOnly()">
                    破解<span class="n">{{ facets?.cracked ?? crackedTotal }}</span>
                  </button>
                </div>
              </section>

              <section class="drawer-group">
                <div class="group-head"><h3>标签</h3><span class="hint">多选 · 同时包含</span></div>
                <input v-model="tagQuery" class="search-inline" type="search" placeholder="搜标签…" aria-label="搜标签" />
                <div class="chips">
                  <button
                    v-for="facet in tagOptions"
                    :key="facet.value"
                    type="button"
                    class="opt"
                    :class="{ on: tagFilters.includes(facet.value) }"
                    @click="applyFilter('tag', facet.value)"
                  >
                    {{ facet.value }}<span class="n">{{ facet.count }}</span>
                  </button>
                </div>
                <p v-if="tagOptions.length === 0" class="muted">没有匹配的标签</p>
              </section>

              <section class="drawer-group">
                <div class="group-head"><h3>演员</h3><span class="hint">多选 · 任一</span></div>
                <input v-model="actorQuery" class="search-inline" type="search" placeholder="搜演员…" aria-label="搜演员" />
                <div class="chips">
                  <button
                    v-for="facet in actorOptions"
                    :key="facet.value"
                    type="button"
                    class="opt"
                    :class="{ on: actorFilters.includes(facet.value) }"
                    @click="applyFilter('actor', facet.value)"
                  >
                    {{ facet.value }}<span class="n">{{ facet.count }}</span>
                  </button>
                </div>
                <p v-if="actorOptions.length === 0" class="muted">没有匹配的演员</p>
              </section>

              <section v-for="group in FACET_GROUPS" :key="group.key" class="drawer-group">
                <div class="group-head"><h3>{{ group.label }}</h3><span class="hint">单选</span></div>
                <div class="chips">
                  <button
                    v-for="facet in facets?.[group.key] ?? []"
                    :key="facet.value"
                    type="button"
                    class="opt"
                    :class="{ on: filters[group.filter] === facet.value }"
                    @click="applyFilter(group.filter, facet.value)"
                  >
                    {{ facet.value }}<span class="n">{{ facet.count }}</span>
                  </button>
                </div>
                <p v-if="facets && (facets[group.key] ?? []).length === 0" class="muted">—</p>
              </section>
            </div>
            <footer class="drawer-foot">
              <span class="foot-count">筛完剩 {{ itemTotal }} 条</span>
              <button type="button" class="ghost" :disabled="!hasFilters" @click="clearFilters">清空全部</button>
              <button type="button" class="primary" @click="toggleFilterDrawer(false)">看这 {{ itemTotal }} 条</button>
            </footer>
          </aside>
          </template>
        </div>

        <!-- 未识别 (影视库): 树。目录一层给"整目录"的动作, 文件一层给"就这一个"的动作 -->
        <div v-else-if="tab === 'unparsed' && isVideoMode" class="pane">
          <button type="button" class="crumb" @click="closeView('unparsed')">← 待办</button>
          <div class="toolbar">
            <span class="muted">
              {{ treeStats.dirs }} 个目录 · {{ treeStats.files }} 个文件
              <span class="hint">（整目录或单个文件都可以匹配 TMDB / 手动加入）</span>
            </span>
            <span class="spacer" />
            <input
              v-model="treeQuery"
              type="search"
              class="tree-search"
              placeholder="筛目录或文件名"
              aria-label="筛选未识别"
            />
            <div class="kind-filter">
              <button type="button" class="chip" :class="{ on: bindKind === 'tv' }" @click="bindKind = 'tv'">
                剧集 {{ treeStats.tv }}
              </button>
              <button type="button" class="chip" :class="{ on: bindKind === 'movie' }" @click="bindKind = 'movie'">
                散集/电影 {{ treeStats.movie }}
              </button>
              <button type="button" class="chip" :class="{ on: bindKind === '' }" @click="bindKind = ''">
                全部 {{ treeStats.dirs }}
              </button>
            </div>
            <span v-if="suggestProgress" class="muted nowrap">
              搜索中 {{ suggestProgress.index }}/{{ suggestProgress.total || "?" }} · {{ suggestProgress.dir }}
            </span>
            <span v-if="bindProgress" class="muted nowrap">
              绑定中 {{ bindProgress.index }}/{{ bindProgress.total || "?" }}
            </span>
            <button
              type="button"
              class="chip"
              :disabled="suggestBusy || treeNodes.length === 0"
              :title="`把当前列表的 ${treeNodes.length} 个目录全部勾上 / 全部取消`"
              @click="toggleSelectAll"
            >
              {{ treeNodes.length > 0 && treeNodes.every((node) => suggestPicked.includes(node.dir)) ? "全不选" : `全选 ${treeNodes.length}` }}
            </button>
            <button type="button" :disabled="busy || suggestBusy || treeStats.dirs === 0" @click="findSuggestions()">
              {{ suggestBusy ? "搜索中…" : suggestPicked.length > 0 ? `找建议 (已勾选 ${suggestPicked.length})` : "批量找建议" }}
            </button>
          </div>

          <ul class="tree">
            <li v-for="node in treeNodes" :key="node.dir" class="tree-dir">
              <div class="tree-row">
                <button
                  type="button"
                  class="tree-caret"
                  :aria-expanded="isExpanded(node)"
                  :aria-label="`${isExpanded(node) ? '收起' : '展开'} ${node.name}`"
                  @click="toggleDir(node)"
                >
                  {{ isExpanded(node) ? "▾" : "▸" }}
                </button>
                <input
                  type="checkbox"
                  class="tree-pick"
                  :checked="suggestPicked.includes(node.dir)"
                  :aria-label="`选择 ${node.name}`"
                  @change="toggleSuggest(node.dir)"
                />
                <div class="tree-label">
                  <div class="cand-name">
                    <span class="mono tree-name" :title="node.dir">{{ node.name }}</span>
                    <span class="badge" :class="{ accent: node.kind === 'tv' }">
                      {{ node.kind === "tv" ? "剧集" : "散集/电影" }}
                    </span>
                    <span class="muted nowrap">
                      {{ node.files.length }} 个文件
                      <template v-if="node.parsed > 0"> · 认出 {{ node.parsed }} 集</template>
                    </span>
                  </div>
                  <div class="cand-meta muted">
                    <template v-if="suggestions[node.dir]">
                      <template v-if="suggestions[node.dir]!.hit">
                        建议：<strong>{{ suggestions[node.dir]!.hit!.title }}</strong>
                        <span class="muted">{{ suggestions[node.dir]!.hit!.year ?? "年份未知" }}</span>
                        <span
                          class="badge"
                          :class="{ accent: suggestions[node.dir]!.confidence === 'high', warn: suggestions[node.dir]!.confidence !== 'high' }"
                        >
                          {{ suggestions[node.dir]!.confidence === "high" ? "很可能是" : "可能是" }}
                        </span>
                        <span v-if="suggestions[node.dir]!.viaAlias" class="badge warn">
                          按别名 {{ suggestions[node.dir]!.viaAlias }}
                        </span>
                      </template>
                      <span v-else-if="suggestions[node.dir]!.error" class="warn">搜索失败: {{ suggestions[node.dir]!.error }}</span>
                      <span v-else class="muted">没搜到，手动搜一次</span>
                    </template>
                    <template v-else-if="fileHitCount(node) > 0">
                      文件级建议 {{ fileHitCount(node) }} 条
                      <span class="muted">（勾上这个目录再点「绑定」，逐个文件绑）</span>
                    </template>
                    <template v-else>{{ node.dir }}</template>
                  </div>
                </div>
                <div class="row-actions">
                  <button type="button" :disabled="busy || selectedId === null" @click="openBindDialog(dirCandidate(node))">
                    {{ node.kind === "tv" ? "整目录绑 TMDB" : "整个目录绑一部片" }}
                  </button>
                  <button
                    type="button"
                    :disabled="busy || selectedId === null"
                    title="谁都搜不到的（UP 主投稿、自录素材）可以手动命名加入库"
                    @click="openLocalDialog(dirCandidate(node))"
                  >
                    手动加入
                  </button>
                  <button v-if="canReveal" type="button" @click="reveal(node.dir)">定位</button>
                </div>
              </div>

              <ul v-if="isExpanded(node)" class="tree-files">
                <li v-for="file in node.files.slice(0, 120)" :key="file.path" class="tree-row is-file">
                  <span class="tree-caret is-ghost" aria-hidden="true" />
                  <div class="tree-label">
                    <div class="cand-name">
                      <span class="mono tree-name" :title="file.path">{{ file.name }}</span>
                      <span v-if="file.episode !== null" class="badge accent nowrap">
                        {{ file.season === null ? "" : `S${file.season}` }}{{ episodeLabel(file.episode) }}
                      </span>
                      <span v-else class="badge warn nowrap">无集号</span>
                      <!-- 电影候选是按文件给建议的, 所以建议挂在文件行上 -->
                      <span v-if="suggestions[file.path]?.hit" class="muted nowrap">
                        建议：{{ suggestions[file.path]!.hit!.title }}
                        <template v-if="suggestions[file.path]!.hit!.year">({{ suggestions[file.path]!.hit!.year }})</template>
                        <span v-if="suggestions[file.path]!.viaAlias" class="badge warn">按别名 {{ suggestions[file.path]!.viaAlias }}</span>
                      </span>
                    </div>
                  </div>
                  <div class="row-actions">
                    <button type="button" :disabled="busy || selectedId === null" @click="openBindDialog(fileCandidate(file))">
                      绑这一集
                    </button>
                    <button type="button" :disabled="busy || selectedId === null" @click="openLocalDialog(fileCandidate(file))">
                      手动加入
                    </button>
                    <button v-if="canReveal" type="button" @click="reveal(file.path)">定位</button>
                  </div>
                </li>
                <li v-if="node.files.length > 120" class="tree-more muted">
                  只列前 120 个文件，共 {{ node.files.length }} 个
                </li>
              </ul>
            </li>
            <li v-if="treeNodes.length === 0" class="tree-empty muted">
              没有待识别的目录。扫一遍库，或者它们都已经绑过了。
            </li>
          </ul>

          <!-- 勾选后才出现的动作条: 没勾选时不占位置, 也不制造"这里有东西等着点"的错觉 -->
          <div v-if="suggestPicked.length > 0" class="bind-bar">
            <span>
              已勾选 {{ suggestPicked.length }} 个目录 · 将搜索 {{ checkedCandidateCount }} 个候选
              <span class="muted">（只搜勾中的这一行，子目录要单独勾）</span>
              <template v-if="pickedSuggestions.length > 0"> · 其中 {{ pickedSuggestions.length }} 条有建议</template>
            </span>
            <span class="spacer" />
            <button type="button" :disabled="suggestBusy" @click="suggestPicked = []">取消勾选</button>
            <button type="button" :disabled="suggestBusy || busy" @click="findSuggestions()">
              只搜勾选的
            </button>
            <button
              type="button"
              class="primary"
              :disabled="suggestBusy || busy || pickedSuggestions.length === 0"
              @click="bindPicked"
            >
              {{ `绑定这 ${pickedSuggestions.length} 条并刮削` }}
            </button>
          </div>
        </div>

        <!-- 未识别 -->
        <div v-else-if="tab === 'unparsed'" class="pane">
          <button type="button" class="crumb" @click="closeView('unparsed')">← 待办</button>
          <div class="toolbar">
            <span class="muted">扫到了但认不出番号的文件: {{ unparsedCount }} 个（不会进入刮削）</span>
            <span class="spacer" />
            <button type="button" aria-label="上一页" title="上一页" :disabled="unparsedPage === 0" @click="goUnparsedPage(unparsedPage - 1)">‹</button>
            <span class="muted">{{ unparsedPage + 1 }}/{{ Math.max(1, Math.ceil(unparsedCount / unparsedPageSize)) }}</span>
            <button
              type="button"
              aria-label="下一页"
              title="下一页"
              :disabled="unparsedPage >= Math.max(1, Math.ceil(unparsedCount / unparsedPageSize)) - 1"
              @click="goUnparsedPage(unparsedPage + 1)"
            >
              ›
            </button>
          </div>
          <table>
            <thead>
              <tr><th>路径</th><th>大小</th><th /></tr>
            </thead>
            <tbody>
              <tr v-for="file in unparsedFiles" :key="file.path">
                <td class="mono" :title="file.path">{{ file.path }}</td>
                <td class="mono">{{ Math.max(1, Math.round(file.size / 1024)) }} KB</td>
                <td class="row-actions">
                  <button type="button" @click="copyPath(file.path)">复制路径</button>
                  <button v-if="canReveal" type="button" @click="reveal(file.path)">定位</button>
                </td>
              </tr>
              <tr v-if="unparsedFiles.length === 0">
                <td colspan="3" class="muted">没有未识别的文件。</td>
              </tr>
            </tbody>
          </table>
        </div>

        <!-- 整理预览 -->
        <div v-else-if="tab === 'plan'" class="pane">
          <button type="button" class="crumb" @click="closeView('plan')">← 待办</button>

          <!-- 番号制: 维度决定第一层目录。影视库没有这一层 —— 形状由条目类型决定 -->
          <div v-if="!isVideoMode" class="lib-config">
            <span class="muted">整理维度</span>
            <select v-model="dimension" :disabled="!selected || busy">
              <option v-for="item in info?.dimensions ?? []" :key="item.id" :value="item.id">
                {{ item.label }} — {{ item.template }}
              </option>
            </select>
            <button type="button" :disabled="!selected || busy || !dimension" @click="applyDimension">切换</button>
            <label class="check">
              <input
                type="checkbox"
                :checked="selected?.organizeEnabled !== false"
                :disabled="!selected || busy"
                @change="toggleOrganize"
              />
              允许整理
            </label>
            <span class="muted">当前模板: <code>{{ selected?.template }}</code></span>
            <span class="spacer" />
            <!-- 这两个也是写磁盘的, 跟整理放在一起: 都要先列清单再确认 -->
            <button type="button" :disabled="busy || !selected || Boolean(organizeBlockedReason)" @click="cleanupDirs">清理空目录</button>
            <button type="button" :disabled="busy || !selected" @click="writeNfoFiles()">同步 NFO</button>
          </div>
          <div v-else class="lib-config">
            <label class="check">
              <input
                type="checkbox"
                :checked="selected?.organizeEnabled !== false"
                :disabled="!selected || busy"
                @change="toggleOrganize"
              />
              允许整理
            </label>
            <span class="muted">
              影视库没有整理维度: 形状由条目类型决定, 剧多一层 Season
            </span>
            <span class="spacer" />
            <button type="button" :disabled="busy || !selected || Boolean(organizeBlockedReason)" @click="cleanupDirs">清理空目录</button>
            <button type="button" :disabled="busy || !selected" @click="writeNfoFiles()">同步 NFO</button>
          </div>
          <p v-if="!isVideoMode" class="muted note-line">
            一个库只选一个维度。多演员时"按演员"取第一演员; 想全部列进目录名, 把模板改成 <code>{actors}/{number}</code>。
          </p>
          <p v-else class="muted note-line">
            剧 <code>剧名 (年份) / Season 01 / 剧名 - S01E01.mkv</code> · 电影
            <code>片名 (年份) / 片名 (年份).mkv</code> · 认不出集号的文件不搬。
          </p>

          <p v-if="organizeBlockedReason" class="warn">整理不可用：{{ organizeBlockedReason }}（预览仍可用）</p>
          <div v-if="!plan" class="muted">点左侧「整理预览」生成计划。</div>
          <template v-else>
            <p class="summary">
              移动 {{ plan.summary.move }} · 写 NFO {{ plan.summary.writeNfo }} · 海报 {{ plan.summary.copyImage }} · 跳过
              {{ plan.summary.skip }}
              <span class="muted">(库根 {{ plan.libraryRoot }})</span>
            </p>

            <!-- 动作放在汇总下面并吸顶: 计划动辄几百行, 放尾巴等于每次都要滑到底 -->
            <p v-if="organizeProgress" class="muted progress-line">
              整理中 {{ organizeProgress.index }}/{{ organizeProgress.total || "?" }} · {{ organizeProgress.key }}
            </p>
            <div class="apply">
              <template v-if="!confirmApply">
                <button
                  type="button"
                  class="primary"
                  :disabled="busy || (plan.summary.move === 0 && plan.summary.copyImage === 0)"
                  @click="confirmApply = true"
                >
                  执行整理…
                </button>
                <span class="muted">
                  默认只是预览; 点这里才会动磁盘 (移动 {{ plan.summary.move }} 个文件{{ plan.summary.copyImage > 0 ? `, 复制 ${plan.summary.copyImage} 张图` : "" }})
                </span>
              </template>
              <template v-else>
                <span class="warn">会移动 {{ plan.summary.move }} 个文件, 不可撤销。确认?</span>
                <button type="button" class="danger" :disabled="busy || Boolean(organizeBlockedReason)" @click="apply">确认执行</button>
                <button type="button" :disabled="busy" @click="confirmApply = false">取消</button>
              </template>
            </div>
            <p v-for="warning in planWarnings" :key="warning" class="warn">{{ warning }}</p>
            <ul class="plan">
              <li v-for="(entry, index) in plan.entries.slice(0, 200)" :key="index" :data-action="entry.action">
                <span class="tag">{{ entry.action }}</span>
                <span v-if="entry.action === 'move'" class="mono">{{ entry.from }} → {{ entry.to }}</span>
                <span v-else class="mono">{{ entry.to ?? entry.from }} {{ entry.reason ?? "" }}</span>
              </li>
            </ul>

          </template>
        </div>

        <!-- 任务: 现在在干什么 + 干过什么 + 失败详情 -->
        <div v-else-if="tab === 'tasks'" class="pane tasks-pane">
          <div v-if="busy" class="running-card">
            <div class="running-head">
              <strong>{{ runningLabel || "进行中" }}</strong>
              <span class="spacer" />
              <span v-if="taskProgress" class="progress">{{ taskProgress.index }}/{{ taskProgress.total }}</span>
              <button type="button" class="danger" @click="cancelRunning">停止</button>
            </div>
            <div v-if="taskProgress" class="task-bar" role="progressbar" :aria-valuenow="taskPercent" aria-valuemin="0" aria-valuemax="100">
              <span class="task-bar-fill" :style="{ width: `${taskPercent}%` }" />
            </div>
            <p v-else class="muted">正在准备…</p>
          </div>

          <p class="muted">
            刮削、翻译、同步 NFO 都会留下记录 —— 关掉软件后仍能看到跑到哪、哪几条失败、并只重跑失败的那些。
            扫描与修正内容类型是秒级动作，不记任务。
          </p>

          <table>
            <thead>
              <tr><th>#</th><th>类型</th><th>状态</th><th>进度</th><th>失败</th><th>开始</th><th>结束</th><th /></tr>
            </thead>
            <tbody>
              <template v-for="task in tasks" :key="task.id">
                <tr :class="{ 'task-open': openTaskId === task.id }">
                  <td class="mono">{{ task.id }}</td>
                  <td>{{ taskTypeLabel(task.type) }}</td>
                  <td :class="`st-${task.status}`">{{ taskStatusLabel(task.status) }}</td>
                  <td class="mono">{{ task.processed }}/{{ task.total }}</td>
                  <td class="mono" :class="{ warn: task.failed > 0 }">{{ task.failed }}</td>
                  <td class="mono muted">{{ formatTime(task.startedAt ?? task.createdAt) }}</td>
                  <td class="mono muted">
                    {{ task.status === "running" || task.status === "queued" ? "进行中" : formatTime(task.finishedAt) }}
                  </td>
                  <td class="row-actions">
                    <button
                      v-if="task.status === 'running' || task.status === 'queued'"
                      type="button"
                      class="danger-ghost"
                      :disabled="busy"
                      title="停止这条任务 (正在进行的工作会收尾)"
                      @click="stopTask(task)"
                    >
                      停止
                    </button>
                    <button
                      v-if="task.failed > 0"
                      type="button"
                      :disabled="busy"
                      title="只重跑这条任务里失败的番号"
                      @click="toggleTaskFailures(task)"
                    >
                      {{ openTaskId === task.id ? "收起" : `失败 ${task.failed}` }}
                    </button>
                    <button
                      v-if="['interrupted', 'failed', 'cancelled', 'done'].includes(task.status)"
                      type="button"
                      :disabled="busy"
                      title="按同样的参数再跑一遍整批"
                      @click="retryTask(task, false)"
                    >
                      整批重跑
                    </button>
                    <button
                      v-if="task.failed > 0 && ['interrupted', 'failed', 'cancelled', 'done'].includes(task.status)"
                      type="button"
                      class="primary"
                      :disabled="busy"
                      @click="retryTask(task, true)"
                    >
                      重跑失败
                    </button>
                  </td>
                </tr>
                <tr v-if="openTaskId === task.id" class="task-detail">
                  <td colspan="8">
                    <p v-if="taskFailureList.length === 0" class="muted">这条任务的日志里没有失败记录。</p>
                    <ul v-else class="failure-list">
                      <li v-for="failure in taskFailureList" :key="`${failure.key}-${failure.index}`">
                        <span class="mono">{{ failure.key }}</span>
                        <span class="fail-reason">{{ failure.error }}</span>
                      </li>
                    </ul>
                  </td>
                </tr>
              </template>
              <tr v-if="tasks.length === 0">
                <td colspan="7" class="muted">还没有任务记录。跑一次刮削、翻译或同步 NFO 就会出现。</td>
              </tr>
            </tbody>
          </table>
        </div>

        <!-- 设置 -->
        <div v-else class="pane settings">
          <h2>数据目录</h2>
          <p class="muted">
            条目、媒体库、配置都在这里。换机器/换用户后看到"没有数据", 通常是这份文件不在预期位置。
          </p>
          <label class="field">
            <span>路径</span>
            <input :value="info?.dataDir ?? ''" readonly class="mono" />
          </label>
          <div class="row">
            <button v-if="!isWeb" type="button" @click="openDataDir">打开数据目录</button>
            <span class="muted">
              当前 {{ info?.libraries ?? 0 }} 个媒体库 · {{ info?.items ?? 0 }} 个条目 · schema v{{ info?.schemaVersion }} ·
              v{{ info?.version }} ({{ info?.dbRuntime }})
              <template v-if="info?.translation">
                · 已翻译 {{ info.translation.translated }} 条 · 待翻译 {{ info.translation.pending }} 条
              </template>
            </span>
          </div>

          <template v-if="!isWeb">
            <h2>版本</h2>
            <p class="muted">
              当前 Kura v{{ info?.version ?? "?" }}。只查线上有没有更新的版本, 不会自动下载安装 ——
              发布包没有代码签名, 自动更新在 Windows 上每次都要点「仍要运行」, 不如把你送到发布页。
            </p>
            <div class="row">
              <button type="button" :disabled="updateChecking" @click="checkForUpdate">
                {{ updateChecking ? "正在查…" : "检查更新" }}
              </button>
              <span v-if="updateCheck?.error" class="muted">查不到: {{ updateCheck.error }}</span>
              <span v-else-if="updateCheck?.newer" class="note">
                有新版本 v{{ updateCheck.latest }}
                <template v-if="updateCheck.publishedAt">（{{ updateCheck.publishedAt.slice(0, 10) }} 发布）</template>
              </span>
              <span v-else-if="updateCheck" class="muted">已是最新 (v{{ updateCheck.latest ?? updateCheck.current }})</span>
            </div>
            <div v-if="updateCheck?.newer && updateCheck.url" class="row">
              <!-- 走 window-open → 主进程 setWindowOpenHandler 转给系统浏览器 -->
              <a :href="updateCheck.url" target="_blank" rel="noreferrer">打开发布页</a>
            </div>
          </template>

          <h2>数据源</h2>
          <p class="muted">
            DMM 走官方 API, 需要 affiliate 凭据（<code>api_id</code> 与 <code>affiliate_id</code>, 两个都要）。
          </p>
          <p class="muted">
            申请是三道关: DMM 会员 → affiliate オーナー登録 → API 利用登録。第二道要<strong>日本住址</strong>与
            <strong>日本银行账户</strong>（用于源泉徴収与付款）, 外加一个自运营站点或 SNS 地址, 审核约 3 个营业日 ——
            没通过就拿不到这两串 id。另外 <code>affiliate_id</code> 末三位必须是 <code>990–999</code>,
            否则 API 一律报错。拿不到不影响其它来源。
          </p>

          <label class="field">
            <span>API ID</span>
            <input v-model="apiIdInput" type="password" spellcheck="false" :placeholder="config?.settings.dmm.apiId || '未设置'" />
          </label>
          <label class="field">
            <span>Affiliate ID</span>
            <input
              v-model="affiliateInput"
              type="password"
              spellcheck="false"
              :placeholder="config?.settings.dmm.affiliateId || '未设置'"
            />
          </label>

          <div class="row">
            <button type="button" class="primary" :disabled="busy" @click="saveConfig">保存</button>
            <button type="button" :disabled="busy" @click="testDmm">测试 DMM</button>
            <button type="button" :disabled="busy" @click="testLlm">测试 LLM</button>
            <a class="muted" href="https://affiliate.dmm.com/api/" target="_blank" rel="noreferrer">
              去申请 / 查看凭据
            </a>
            <span v-if="llmTest" class="muted">模型 {{ llmTest.model }} 回: {{ llmTest.sample }}</span>
            <span class="muted">
              {{ config?.dmmConfigured ? "DMM 已配置" : "DMM 未配置" }}
              <template v-if="config?.dmmFromEnv">(环境变量生效中)</template>
            </span>
          </div>

          <p v-if="dmmTest" class="note">
            {{ dmmTest.ok ? "连接成功" : "未通过" }} ({{ dmmTest.status }})
            <template v-if="dmmTest.fields?.length">· 取到 {{ dmmTest.fields.length }} 个字段</template>
            <template v-if="dmmTest.missing?.length">· 缺 {{ dmmTest.missing.join(", ") }}</template>
            <template v-if="dmmTest.error">· {{ dmmTest.error }}</template>
          </p>

          <p v-if="config" class="path">{{ config.path }}</p>

          <h2>影视来源 (TMDB)</h2>
          <p class="muted">
            影视库（剧集 / 动画 / 综艺 / 电影）唯一的数据来源。免费申请，选 personal use 即可；
            key 只存在本地 config.json，不发往任何第三方（除了 TMDB 自己的请求）。
          </p>
          <label class="field">
            <span>API Key</span>
            <input
              v-model="tmdbKeyInput"
              type="password"
              spellcheck="false"
              :placeholder="config?.settings.tmdbApiKey || '未设置'"
            />
          </label>
          <div class="row">
            <button type="button" :disabled="busy" @click="saveConfig">保存</button>
            <button type="button" :disabled="busy" @click="testTmdb">测试 TMDB</button>
            <a class="muted" href="https://www.themoviedb.org/settings/api" target="_blank" rel="noreferrer">
              去申请 / 查看 key
            </a>
            <span class="muted">
              {{ config?.tmdbConfigured ? "TMDB 已配置" : "TMDB 未配置" }}
              <template v-if="config?.tmdbFromEnv">(环境变量生效中)</template>
            </span>
          </div>
          <p v-if="tmdbTest" class="note">
            {{ tmdbTest.ok ? "连接成功" : "未通过" }} ({{ tmdbTest.status }})
            <template v-if="tmdbTest.title">· 查到《{{ tmdbTest.title }}》</template>
            <template v-if="tmdbTest.originalTitle">· 原名 {{ tmdbTest.originalTitle }}</template>
            <template v-if="tmdbTest.error">· {{ tmdbTest.error }}</template>
          </p>

          <h2>翻译 (日 → 中)</h2>
          <p class="muted">
            只翻含假名的日文; 演员名不翻。译文覆盖标题/简介, 原文另存, NFO 的 originaltitle 与目录名仍用日文。
          </p>
          <label class="field">
            <span>接口地址</span>
            <input v-model="llmBaseUrlInput" spellcheck="false" :placeholder="config?.settings.llm.baseUrl || 'https://api.deepseek.com/v1'" />
          </label>
          <label class="field">
            <span>API Key</span>
            <input v-model="llmApiKeyInput" type="password" spellcheck="false" :placeholder="config?.settings.llm.apiKey || '未设置'" />
          </label>
          <label class="field">
            <span>模型</span>
            <input v-model="llmModelInput" spellcheck="false" :placeholder="config?.settings.llm.model || 'deepseek-chat'" />
          </label>
          <div class="row">
            <label class="check">
              <input v-model="translateOn" type="checkbox" />
              刮削后自动翻译
            </label>
            <span class="muted">{{ info?.llmConfigured ? "LLM 已配置" : "LLM 未配置" }}</span>
          </div>
          <label class="check">
            <input v-model="suggestAliasesOn" type="checkbox" />
            找建议时用 AI 补别名
          </label>
          <p class="muted hint">
            正则抽出来的名字在 TMDB 一条都搜不到时, 问一次模型"它还可能叫什么"(港台译名/外文原名),
            拿它给的写法再搜一遍。**模型只产搜索词**, 命中与否仍由 TMDB 决定, 找到的一律降一档并标「按别名」。
            只对搜不到的候选发请求, 同一个文件名只问一次(缓存)。
          </p>

          <h2>JavDB 登录</h2>
          <p class="muted">
            JavDB 的**无码/素人条目详情页要求登录** —— 不填 Cookie 时这类条目只能靠别的来源，
            抓不到会明确提示「需要登录」(不再误报成「没有这个番号」)。
            在浏览器登录 javdb.com 后，开发者工具 → Network → 任一请求的 <code>Cookie</code> 整串复制进来。
            存在 config.json (0600)，界面和日志只回显后四位。
          </p>
          <label class="field">
            <span>JavDB Cookie</span>
            <input
              v-model="javdbCookieInput"
              type="password"
              spellcheck="false"
              aria-label="JavDB Cookie"
              :placeholder="config?.javdbCookieFromEnv ? '已由 KURA_JAVDB_COOKIE 环境变量提供' : config?.settings.javdbCookie || '粘贴浏览器里的 Cookie 整串'"
            />
          </label>
          <p v-if="config?.settings.javdbCookie" class="muted hint">
            当前: {{ config.settings.javdbCookie }}（留空表示不改）
          </p>

          <h2>刮削</h2>
          <label class="field">
            <span>同时刮削几条</span>
            <input v-model.number="scrapeConcurrencyInput" type="number" min="1" max="8" step="1" />
          </label>
          <p class="muted hint">
            单条刮削要串好几个请求, 时间几乎全在等网络 —— 同时跑 3 条大约快一倍。
            上限 8: 再高 JavDB 会 403。小水管/被限流时调回 1。
          </p>

          <label class="field">
            <span>破解关键字</span>
            <input
              v-model="crackedKeywordsInput"
              spellcheck="false"
              aria-label="破解关键字"
              placeholder="无码, 破解, uncensored, u, uc, ltx"
            />
          </label>
          <p class="muted hint">
            原始文件名里带这些词就标成「破解」(列表/海报墙上有角标, 筛选栏有入口, 也会写进 nfo)。
            中文与长词按**子串**比, 纯拉丁且 3 个字母以内按**整词**比 (`u` 不会命中 `uncut`)。
            留空 = 关掉关键字判定。<strong>改完要重新扫描一次</strong>才会重新判定。
            <button
              type="button"
              class="link"
              :disabled="!config?.crackedKeywordsDefault"
              @click="crackedKeywordsInput = (config?.crackedKeywordsDefault ?? []).join(', ')"
            >
              恢复默认
            </button>
          </p>

          <h2>图片</h2>
          <p class="muted">
            刮削顺手把海报/剧照存进本地缓存(只读一次网络)。缓存里的图会被「整理」复制成
            <code>poster.jpg</code> / <code>fanart.jpg</code>, 也是「下载图片」的来源 ——
            关掉之后这两处都要临时再下一次。
          </p>
          <label class="check">
            <input v-model="saveImagesOn" type="checkbox" />
            刮削时下载图片
          </label>

          <template v-if="!isWeb">
          <h2>手机播放（局域网）</h2>
          <p class="muted">
            可选功能，默认关闭。打开后电脑会在局域网内启动一个只读 HTTP 服务：手机连同一 Wi-Fi，
            用浏览器打开下面的地址即可浏览影片、看封面、播放并拖动进度；
            也可以复制视频直链丢给 VLC / MX Player。所有请求都要带随机 token，只读不改库，不转码；
            关闭开关或退出 Kura 会立刻停掉服务。端口固定使用 48620–48639（尽量从 48620 起）；
            启动时若端口被旧 Kura 进程占用，会先结束旧 Kura 后重试原端口，不会结束无关程序。
          </p>
          <div class="row">
            <label class="check">
              <input
                type="checkbox"
                :checked="lanPlay?.running === true"
                :disabled="busy || lanBusy"
                @change="toggleLanPlay"
              />
              开启手机播放（局域网）
            </label>
            <span v-if="lanPlay?.running" class="muted">已监听端口 {{ lanPlay.port }}</span>
            <span v-else class="muted">未开启</span>
          </div>
          <p v-if="lanPlay?.error" class="warn">启动失败：{{ lanPlay.error }}</p>
          <label class="check">
            <input
              type="checkbox"
              :checked="lanPlay?.hardwareTranscode === true"
              :disabled="busy || lanBusy"
              @change="toggleLanHardware"
            />
            可选硬件转码（默认关闭，自动探测 NVENC / QSV / AMF）
          </label>
          <p class="muted hint">
            关闭时固定用软件编码 libx264（兼容优先）。开启后后台用短合成帧实际编码探测本机 NVIDIA NVENC /
            Intel QSV / AMD AMF，不会阻塞启动或起播；只有视频全转码（安卓 HLS 与网页转码）可能用硬编，
            原画直连、无损重封装、仅转音频不受影响。硬编初始化或运行失败会自动回退 libx264，
            并在本次运行内不再反复尝试；当前播放会话随之安全重建。Kura 不安装驱动，驱动/显卡需系统已有；
            此偏好只保存在本机 config.json，局域网客户端无法修改。
          </p>
          <template v-if="lanPlay?.running">
            <p v-if="!lanPlay.hasLanAddress" class="warn">
              没有检测到局域网 IPv4 地址（可能没连 Wi-Fi / 网线），下面的地址只能本机访问。
            </p>
            <ul v-if="lanPlay.urls.length" class="lan-urls">
              <li v-for="url in lanPlay.urls" :key="url">
                <code>{{ url }}</code>
                <button type="button" class="link" @click="copyLanUrl(url)">复制</button>
              </li>
            </ul>
          </template>

          </template>

          <h2>代理</h2>
          <label class="field">
            <span>代理地址</span>
            <input
              v-model="proxyInput"
              spellcheck="false"
              aria-label="代理地址"
              :placeholder="
                config?.settings.proxy ||
                (isWeb ? '留空 = 服务端直连，或填 192.168.1.20:7890' : '留空 = 跟随系统代理, 或填 127.0.0.1:7890')
              "
            />
          </label>
          <p v-if="isWeb" class="muted">
            留空 = 服务端直连（可用环境变量 <code>KURA_PROXY</code> 指定）。填代理地址如
            <code>192.168.1.20:7890</code>（Clash 跑在另一台电脑时填那台电脑的局域网 IP + Clash 的 HTTP 端口，
            并在 Clash 打开「允许局域网连接 / Allow LAN」、防火墙放行该端口）；也可先填
            <code>auto</code>（在服务端本机探测常见代理端口）或点「测试代理」。没写 <code>http://</code> 会自动补上。
          </p>
          <p v-else class="muted">
            留空即跟随 Windows 系统代理(Clash 开系统代理或 TUN 即可)。填 <code>auto</code> 会在启动时探测常见端口;
            也可直接填 <code>127.0.0.1:7890</code>(没写 http:// 会自动补上)。
          </p>
          <div class="row">
            <button type="button" :disabled="busy" @click="testProxy">测试代理</button>
            <!--
              三句话分开说: 配置的那个地址通不通 / 实际在用哪一个 / 本机哪些端口在听。
              以前只要本机没端口就一律报"没有代理在监听", 填局域网地址的人会被误导。
            -->
            <span v-if="proxyTest" class="muted">
              配置: {{ proxyTest.configured || (isWeb ? "(直连)" : "(跟随系统)") }} · 实际在用:
              {{ proxyTest.effective }} ·
              <template v-if="proxyTest.configuredReachable === true">该地址可达</template>
              <span v-else-if="proxyTest.configuredReachable === false" class="warn">
                连不上 {{ proxyTest.configured }} —— 检查 IP/端口, 或代理软件是否允许局域网连接
              </span>
              <template v-else-if="proxyTest.configured === 'auto'">
                <template v-if="proxyTest.reachable.length">本机监听中: {{ proxyTest.reachable.join(", ") }}</template>
                <span v-else class="warn">本机没有常见代理端口在监听 —— 代理软件没开, 或端口不是 7890/7891/7897/1080/10808</span>
              </template>
              <template v-else>{{ isWeb ? "服务端未配置代理, 直连" : "跟随系统代理, 不单独探测" }}</template>
            </span>
          </div>

          <h2>来源状态</h2>
          <ul class="src-list">
            <li v-for="source in info?.sources ?? []" :key="source.id">
              <span class="tag" :data-ready="source.status === 'ready'">{{ source.status }}</span>
              <strong>{{ source.id }}</strong>
              <span class="muted">{{ source.label }}</span>
              <span v-if="source.missing.length" class="warn">缺 {{ source.missing.join(", ") }}</span>
            </li>
          </ul>
        </div>

        <div v-if="events.length" class="events">
          <span v-for="(event, index) in events.slice(0, 12)" :key="index" :data-type="event.type" class="mono">
            {{ event.type.replace("file.", "") }} {{ event.path.split(/[\\/]/).pop() }}
          </span>
        </div>
      </section>
    </div>

    <!-- 看大图: 点封面放大, 点任意处或按 Esc 关闭 -->
    <div
      v-if="zoom"
      class="lightbox"
      role="dialog"
      aria-modal="true"
      aria-label="封面大图"
      tabindex="-1"
      ref="lightboxEl"
      @click="zoom = null"
      @keydown.esc="zoom = null"
    >
      <img :src="zoom" alt="" />
      <button type="button" class="ghost lightbox-close" aria-label="关闭大图" @click.stop="zoom = null">×</button>
    </div>
  <!-- 绑定: 搜 TMDB → 选一部 → 绑整个目录。选错会让整季集名全错, 所以不自动挑 -->
  <div v-if="bindDialog" class="lightbox" role="dialog" aria-modal="true" aria-label="绑定到 TMDB" @keydown.esc="bindDialog = null">
    <div class="bind-modal">
      <header>
        <strong>{{ bindDialog.mode === "rebind" ? "改绑到别的 TMDB 条目" : "绑定到 TMDB" }}</strong>
        <span class="spacer" />
        <button class="ghost" type="button" aria-label="关闭" title="关闭" @click="bindDialog = null">×</button>
      </header>
      <p class="muted">
        <template v-if="bindDialog.mode === 'rebind'">
          把「{{ bindDialog.label }}」改绑到别的 TMDB 条目 —— 文件不会动, 只换身份
        </template>
        <template v-else-if="bindDialog.dir">
          {{ bindDialog.dir.name }} · {{ bindDialog.dir.files }} 个文件
          <template v-if="bindDialog.dir.seasons.length > 0"> · 季 {{ bindDialog.dir.seasons.join(", ") }}</template>
        </template>
      </p>
      <div class="bind-kind">
        <span class="muted">搜</span>
        <button type="button" :class="{ on: bindDialog.kind === 'tv' }" @click="bindDialog.kind = 'tv'; bindDialog.hits = []">剧集</button>
        <button type="button" :class="{ on: bindDialog.kind === 'movie' }" @click="bindDialog.kind = 'movie'; bindDialog.hits = []">电影</button>
        <span class="muted">· 从文件名推断的，可以改</span>
      </div>
      <label v-if="bindDialog.kind === 'tv' && bindDialog.mode !== 'rebind'" class="bind-season">
        <span class="muted">季</span>
        <input v-model="bindDialog.season" type="number" min="0" placeholder="自动" aria-label="强制季号" />
        <span class="muted">留空 = 按文件名/目录自动判断；同一部剧的第二个目录填 2</span>
      </label>
      <div class="bind-search">
        <input
          v-model="bindDialog.query"
          type="search"
          :placeholder="bindDialog.kind === 'tv' ? '剧名（中文或原名）' : '片名'"
          @keyup.enter="searchTmdb"
        />
        <button type="button" :disabled="bindDialog.busy || bindDialog.query.trim().length === 0" @click="searchTmdb">
          {{ bindDialog.busy ? "处理中…" : "搜索" }}
        </button>
      </div>
      <ul class="bind-hits">
        <li v-for="hit in bindDialog.hits" :key="hit.key">
          <button type="button" :disabled="bindDialog.busy" @click="bindDir(hit)">
            <strong>{{ hit.title }}</strong>
            <small class="muted">{{ hit.year ?? "年份未知" }} · TMDB {{ hit.id }}</small>
          </button>
        </li>
        <li v-if="!bindDialog.busy && bindDialog.hits.length === 0" class="muted">还没搜。</li>
      </ul>
    </div>
  </div>

  <!-- 手动加入: 谁都搜不到的 (UP 主投稿/自录素材) 也能进库。不连来源, 只建本地条目 -->
  <div v-if="localDialog" class="lightbox" role="dialog" aria-modal="true" aria-label="手动加入库" @keydown.esc="localDialog = null">
    <div class="bind-modal">
      <header>
        <strong>手动加入库</strong>
        <span class="spacer" />
        <button class="ghost" type="button" aria-label="关闭" title="关闭" @click="localDialog = null">×</button>
      </header>
      <p class="muted">
        {{ localDialog.dir.name }} · {{ localDialog.dir.files }} 个文件
        <br />
        不会去任何网站找数据，也不参与刮削；标题、简介之后可以在条目页自己填。
      </p>
      <label class="local-title">
        <span class="muted">标题</span>
        <input v-model="localDialog.title" type="text" placeholder="条目名" aria-label="条目标题" @keyup.enter="bindLocalDir" />
      </label>
      <div class="bind-kind">
        <span class="muted">类型</span>
        <button type="button" :class="{ on: localDialog.type === 'tv' }" @click="localDialog.type = 'tv'">剧集</button>
        <button type="button" :class="{ on: localDialog.type === 'movie' }" @click="localDialog.type = 'movie'">电影</button>
      </div>
      <p class="muted">
        剧集 = 这一个目录算一部剧（多个文件）；电影 = 只算这一个视频。
        加入后会标成 <strong>UGC（本地）</strong>，整理不会动它们。
      </p>
      <footer class="local-actions">
        <button type="button" :disabled="localDialog.busy" @click="localDialog = null">取消</button>
        <button
          type="button"
          class="primary"
          :disabled="localDialog.busy || localDialog.title.trim().length === 0"
          @click="bindLocalDir"
        >
          {{ localDialog.busy ? "加入中…" : "加入库" }}
        </button>
      </footer>
    </div>
  </div>

  <!-- 同步 NFO 的结果/预览面板: 原生 confirm 塞不下 2641 条清单, 失败也标不红 -->
    <div
      v-if="nfoDialog.open && nfoDialog.report"
      class="nfo-modal"
      role="dialog"
      aria-modal="true"
      aria-label="同步 NFO"
      @keydown.esc="nfoDialog.open = false"
    >
      <div class="nfo-modal-body">
        <header>
          <strong>同步 NFO · «{{ selected?.name }}»</strong>
          <button type="button" class="ghost" aria-label="关闭" @click="nfoDialog.open = false">×</button>
        </header>

        <p class="summary">
          写回 {{ nfoDialog.report.written }} · 新建 {{ nfoDialog.report.created }} · 读入 {{ nfoDialog.report.imported }} ·
          跳过 {{ nfoDialog.report.skipped }}
          <span v-if="nfoDialog.report.errors" class="fail"> · 失败 {{ nfoDialog.report.errors }}</span>
        </p>

        <div class="nfo-filters">
          <button type="button" class="chip" :class="{ on: !nfoDialog.errorsOnly }" @click="nfoDialog.errorsOnly = false">
            有变化 ({{ nfoDialog.report.entries.filter((entry) => entry.action !== "skip").length }})
          </button>
          <button
            type="button"
            class="chip"
            :class="{ on: nfoDialog.errorsOnly }"
            :disabled="nfoDialog.report.errors === 0"
            @click="nfoDialog.errorsOnly = true"
          >
            只看失败 ({{ nfoDialog.report.errors }})
          </button>
        </div>

        <ul class="nfo-list">
          <li v-for="entry in nfoEntries(nfoDialog.report).slice(0, 300)" :key="entry.nfoPath">
            <div class="nfo-line">
              <span class="mono">{{ entry.number }}</span>
              <span class="nfo-action">{{
                entry.error ? "失败" : entry.action === "create" ? "新建" : entry.action === "import" ? "读入" : "写回"
              }}</span>
              <span v-if="entry.error" class="fail-reason">{{ entry.error }}</span>
              <span v-else class="muted nfo-changes">{{ entry.changed.slice(0, 3).join(" · ") }}</span>
            </div>
            <div class="mono nfo-path" :title="entry.nfoPath">{{ entry.nfoPath }}</div>
          </li>
        </ul>
        <p v-if="nfoEntries(nfoDialog.report).length > 300" class="muted">
          只列前 300 条，共 {{ nfoEntries(nfoDialog.report).length }} 条。
        </p>

        <footer>
          <template v-if="nfoDialog.phase === 'preview'">
            <button type="button" @click="nfoDialog.open = false">取消</button>
            <button
              type="button"
              class="primary"
              :disabled="busy || nfoDialog.report.written + nfoDialog.report.created + nfoDialog.report.imported === 0"
              @click="applyNfoSync"
            >
              写入
            </button>
          </template>
          <template v-else-if="nfoDialog.phase === 'running'">
            <span class="muted">正在写… {{ nfoProgress?.index ?? 0 }}/{{ nfoProgress?.total ?? "?" }}</span>
          </template>
          <template v-else>
            <button type="button" class="chip" @click="nfoDialog.open = false; tab = 'tasks'">在任务里查看</button>
            <button type="button" @click="nfoDialog.open = false">完成</button>
            <button
              v-if="nfoDialog.report.errors > 0"
              type="button"
              class="primary"
              :disabled="busy"
              @click="nfoDialog.errorsOnly = true; applyNfoSync()"
            >
              只重试失败的 {{ nfoDialog.report.errors }} 个
            </button>
          </template>
        </footer>
      </div>
    </div>

    <!-- Ctrl K 命令面板: 条目与动作都能搜, 上下键 / Enter 走同一份可选列表 -->
    <div v-if="paletteOpen" class="palette-veil" @click.self="closePalette()">
      <div class="palette" role="dialog" aria-modal="true" aria-label="搜索条目、执行动作">
        <div class="palette-input">
          <span class="muted">›</span>
          <input
            ref="paletteInput"
            v-model="paletteQuery"
            type="text"
            placeholder="搜条目或动作：番号、标题、扫、刮、整理…"
            aria-label="搜索条目或动作"
          />
          <kbd>Esc</kbd>
        </div>
        <ul class="palette-list">
          <template v-if="paletteItemRows.length > 0">
            <li class="palette-group">条目</li>
            <li
              v-for="row in paletteItemRows"
              :key="row.id"
              class="palette-hit palette-item-hit"
              :class="{ on: row.id === paletteActiveId }"
            >
              <button type="button" @click="runPaletteEntry(row)">
                <CoverThumb
                  :src="imageUrl(row.item.coverUrl)"
                  :alt="displayTitle(row.item)"
                  :initial="posterInitial(row.item)"
                  img-class="palette-cover"
                  blank-class="palette-cover palette-cover-blank"
                />
                <span class="palette-item-text">
                  <span class="palette-item-title">
                    <span class="mono palette-item-number">{{ row.item.number }}</span>
                    <span class="palette-item-name">{{ displayTitle(row.item) }}</span>
                  </span>
                  <small v-if="paletteItemSub(row.item)">{{ paletteItemSub(row.item) }}</small>
                </span>
                <span class="spacer" />
                <kbd>Enter</kbd>
              </button>
            </li>
          </template>
          <li v-if="paletteItemLoading && paletteQuery.trim()" class="palette-hint muted">正在搜索条目…</li>
          <template v-if="paletteActionRows.length > 0">
            <li v-if="paletteItemRows.length > 0" class="palette-group">动作</li>
            <li
              v-for="row in paletteActionRows"
              :key="row.id"
              class="palette-hit"
              :class="{ on: row.id === paletteActiveId, off: row.disabled }"
            >
              <button type="button" :disabled="row.disabled" @click="runPaletteEntry(row)">
                <span>{{ row.action.title }}</span>
                <small>{{ row.action.hint }}</small>
                <span class="spacer" />
                <kbd>Enter</kbd>
              </button>
            </li>
          </template>
          <li v-if="paletteEmptyMessage" class="palette-empty muted">{{ paletteEmptyMessage }}</li>
        </ul>
      </div>
    </div>

  <!-- 浏览器目录选择: 建库/搬库根不能弹 Electron 对话框 -->
  <PathPickerModal
    v-if="pathPicker"
    :title="pathPicker.title"
    :initial-path="pathPicker.mode === 'relocate' ? pathPicker.initialPath : undefined"
    @pick="onPathPicked"
    @close="pathPicker = null"
  />
  </main>
  </template>
</template>

<style>
:root {
  color-scheme: dark;
  --bg: #0f1115;
  --panel: #171a21;
  /* 这两档"表面"以前只有引用没有定义: var() 解析失败会静默退回继承,
     结果选中行没有底色、主按钮文字继承成浅色 (浅字压蓝底 = 2.58:1)。 */
  --panel-2: #1e232d;
  --panel-3: #232935;
  --line: #262b35;
  --text: #e6e8ee;
  --muted: #8b93a7;
  /* 元信息(字段来源/次要标注): 在 panel 上 4.53:1, 刚过 AA 正文线 —— 再暗就是不可见 */
  --text-faint: #78829b;
  --accent: #5b8cff;
  --ok: #4ec9a5;
  --warn: #e5b567;
  --danger: #ff7b72;
  --danger-line: #b3403a;
  --line-strong: #3a455c;
  /* 主色上的文字: 用最暗的背景色, 5.97:1。别再让 color 失继承。 */
  --on-accent: #0f1115;
  /* ---- 设计令牌: 圆角/间距/字号成体系, 不再散落 magic number ---- */
  /* 圆角按"元件级别"分档: 小控件 < 卡片 < 面板, 不再按数字大小命名 */
  --radius-xs: 8px; /* 仅限缩略图这类小方块, 12px 会把小图吃掉 */
  --radius-sm: 12px; /* 按钮 / 输入 / 选择器 */
  --radius-md: 16px; /* 卡片 / 图片画框 */
  --radius-lg: 20px; /* 浮层面板 / 大图弹层 */
  --radius-pill: 999px;
  --ease: cubic-bezier(0.2, 0, 0, 1);
  /* ---- 字阶: 视觉上只有三层 —— 标题(18/16) / 正文(14) / 标签(12) ---- */
  --fs-display: 18px;
  --fs-section: 16px;
  --fs-body: 14px;
  --fs-label: 12px;

  font-family: ui-sans-serif, system-ui, -apple-system, "Segoe UI", "Noto Sans SC", sans-serif;
}

html,
body {
  margin: 0;
  height: 100%;
  /* 整页不滚动: 滚动都发生在各自的面板里。以前这里是可滚的, 而标题栏的 1px 边框
     正好把总高撑出 100vh, 于是右边常年挂一条没用的滚动条。 */
  overflow: hidden;
  background: var(--bg);
  color: var(--text);
}

#app {
  height: 100%;
}

.shell {
  display: flex;
  flex-direction: column;
  /* 标题栏占掉 36px(它自己 box-sizing: border-box, 边框算在内) */
  height: calc(100% - 36px);
  box-sizing: border-box;
}

/* ---------------------------------------------------------------- 自绘标题栏 */
.titlebar {
  display: flex;
  align-items: center;
  gap: 4px;
  box-sizing: border-box;
  height: 36px;
  padding: 0 8px;
  background: var(--panel);
  border-bottom: 1px solid var(--line);
  /* 整条可拖动窗口; 里面的按钮必须 no-drag, 否则点不动 */
  -webkit-app-region: drag;
  user-select: none;
}

.titlebar-brand {
  padding: 0 8px;
  color: var(--text);
  font-size: var(--fs-label);
  letter-spacing: 1px;
}

.titlebar-drag {
  flex: 1;
  height: 100%;
}

.titlebar-status {
  padding-right: 8px;
  font-size: var(--fs-label);
}

.titlebar-btn {
  -webkit-app-region: no-drag;
  display: grid;
  place-items: center;
  min-width: 36px;
  padding: 8px 12px;
  line-height: 1;
  border: 0;
  border-radius: var(--radius-xs);
  background: transparent;
  color: var(--muted);
  font-size: var(--fs-label);
}

.titlebar-btn:hover {
  background: var(--panel-2);
  color: var(--text);
}

.titlebar-btn.close:hover {
  background: var(--danger-line);
  color: var(--text);
}

.top {
  display: flex;
  align-items: baseline;
  gap: 12px;
  padding: 16px 20px;
  border-bottom: 1px solid var(--line);
}

h1 {
  margin: 0;
  font-size: var(--fs-display);
  font-weight: 600;
  /* 大字号要收紧字距, 否则标题看着比正文松散 */
  letter-spacing: -0.02em;
}

.meta,
.muted {
  color: var(--muted);
  font-size: var(--fs-label);
}

/* 侧边栏库列表: 名字旁边一个铅笔, 点了就地改名 */
/* ---- 库行: 三态 (正常 / 改名 / 删除确认) ----
   动作按钮浮在行右侧、悬停或键盘聚焦才出现; 常驻两个图标会让整列像工具栏。
   `.libs button` 上有 width:100% + flex-direction:column, 这里的按钮都要显式覆盖。 */
.lib-row {
  position: relative;
  display: flex;
  align-items: stretch;
}

/* 拖动排序: 整行是拖柄(不是某个图标), 但只有真的移动了才显示这三种状态 */
.libs li {
  position: relative;
  cursor: grab;
  /* 让位的行平滑挪一格; 被拖那行在 .dragging 里把过渡关掉, 否则会"追不上"鼠标 */
  transition: transform 160ms var(--ease);
}

.libs li.dragging {
  z-index: 5;
  cursor: grabbing;
  transition: none;
  /* 关键: 被拖那行跟着鼠标走, 如果它还吃指针事件, `elementFromPoint` 永远返回它自己,
     落点就永远是"原地不动" —— 表现就是"拖了但几乎换不了位置" */
  pointer-events: none;
  /* 被拿起来的观感: 抬高一点 + 投影, 而不是变半透明(半透明会让人以为它要消失) */
  border-radius: var(--radius-sm);
  background: var(--panel-2);
  box-shadow: 0 10px 28px rgb(0 0 0 / 45%);
}

/* 拖动期间别选中文字 —— 否则拖过快时整列库名都被刷蓝 */
.libs.is-dragging {
  user-select: none;
}

/* 落点: 一条线 + 落点行极淡的底。只画线的话, 线在行与行之间只有 2px, 拖的时候
   眼睛根本抓不住"现在到底插到谁那儿"。底色用 8% 主色, 不盖名字。 */
.libs li.drop-here {
  background: color-mix(in srgb, var(--accent) 9%, transparent);
  border-radius: var(--radius-sm);
}

.libs li.drop-here::after {
  content: "";
  position: absolute;
  inset: -2px 4px auto;
  height: 3px;
  border-radius: 2px;
  background: var(--accent);
  box-shadow: 0 0 8px var(--accent);
}

.lib-row .lib {
  flex: 1;
  min-width: 0;
}

.libs .lib strong {
  display: flex;
  gap: 4px;
  align-items: center;
  min-width: 0;
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
}

/* 动作按钮**浮在行右端**而不是占位: 常驻占位会把 240px 的侧栏挤掉 88px,
   库名和路径全被压成一截。背景取行底色, 让字从按钮下面干净地消失。 */
.libs .lib-actions {
  position: absolute;
  top: 50%;
  right: 0;
  display: flex;
  gap: 4px;
  align-items: center;
  padding-left: 20px;
  transform: translateY(-50%);
  /* 用渐变而不是一块实心背景: 实心块会把行尾的「只索引」角标切成半个空胶囊 */
  background: linear-gradient(to right, transparent, var(--bg) 20px);
  opacity: 0;
  transition: opacity 120ms var(--ease);
}

.libs li.active .lib-actions {
  background: linear-gradient(to right, transparent, var(--panel-2) 20px);
}

.libs li:hover .lib-actions,
.libs li.active .lib-actions,
.lib-actions:focus-within {
  opacity: 1;
}

.libs .lib-actions button {
  display: grid;
  place-items: center;
  width: 44px;
  height: 44px;
  padding: 0;
  border: 1px solid transparent;
  border-radius: var(--radius-xs);
  background: none;
  color: var(--text-faint);
  font-size: 14px;
  line-height: 1;
  cursor: pointer;
  transition: background 120ms var(--ease), color 120ms var(--ease);
}

.libs .lib-actions button:hover {
  background: var(--panel-3);
  color: var(--text);
}

/* 删除是唯一会造成损失的动作: 只在它自己身上用危险色, 别把整行染红 */
.libs .lib-actions button.danger-action:hover {
  border-color: var(--danger-line);
  color: var(--danger);
}

/* 改名: 卡片内联一条输入, 高度与库行一致 (44px 触控), 保存/取消各一个方形按钮 */
.lib-edit {
  display: flex;
  flex-direction: column;
  gap: 6px;
  padding: 4px;
  border: 1px solid var(--accent);
  border-radius: var(--radius-sm);
  background: var(--panel-2);
}

.lib-edit-row {
  display: flex;
  gap: 4px;
  align-items: center;
}

.lib-edit-row input {
  flex: 1;
  min-width: 0;
  height: 44px;
  padding: 0 8px;
  border: 0;
  border-radius: var(--radius-xs);
  background: none;
  color: var(--text);
  font: inherit;
  font-size: var(--fs-body);
}

.lib-edit-row input:focus {
  outline: none;
}

.lib-edit-check {
  gap: 6px;
  padding: 2px 6px 4px;
  font-size: var(--fs-label);
  cursor: pointer;
}

.libs .lib-edit-check input {
  flex: none;
  width: auto;
  height: auto;
  margin: 0;
  padding: 0;
}

.libs .lib-edit button {
  display: grid;
  place-items: center;
  flex: none;
  width: 44px;
  height: 44px;
  padding: 0;
  border: 1px solid var(--line);
  border-radius: var(--radius-xs);
  background: var(--panel);
  color: var(--text-faint);
  font-size: var(--fs-label);
  line-height: 1;
  cursor: pointer;
}

.libs .lib-edit button:hover {
  color: var(--text);
}

.libs .lib-edit .lib-edit-ok {
  border-color: var(--accent);
  color: var(--accent);
}

.libs .lib-edit .lib-edit-ok:hover {
  background: var(--accent);
  color: var(--on-accent);
}

/* 删除确认: 就地一张危险色卡片, 把"磁盘文件不动"写在正文里 */
.lib-confirm {
  display: grid;
  gap: 8px;
  padding: 12px;
  border: 1px solid var(--danger-line);
  border-radius: var(--radius-sm);
  background: var(--panel-2);
}

.lib-confirm p {
  margin: 0;
  font-size: var(--fs-label);
  line-height: 1.6;
  color: var(--text);
}

.lib-confirm-actions {
  display: flex;
  gap: 8px;
}

.libs .lib-confirm-actions button {
  width: auto;
  min-height: 44px;
  padding: 8px 16px;
  border: 1px solid var(--line);
  border-radius: var(--radius-xs);
  background: var(--panel);
  color: var(--text);
  font-size: var(--fs-label);
  cursor: pointer;
}

.libs .lib-confirm-actions button:hover {
  border-color: var(--line-strong);
}

.libs .lib-confirm-actions button.danger {
  border-color: var(--danger-line);
  color: var(--danger);
}

.libs .lib-confirm-actions button.danger:hover {
  background: var(--danger);
  border-color: var(--danger);
  color: var(--on-accent);
}

/* 条目列表里的封面缩略图 */
.cover {
  width: 46px;
  height: 64px;
  object-fit: cover;
  border-radius: var(--radius-xs);
  display: block;
  background: var(--panel-2);
}

.cover.placeholder {
  display: flex;
  align-items: center;
  justify-content: center;
  color: var(--muted);
  font-size: var(--fs-label);
}

.search {
  width: 220px;
  padding: 4px 8px;
  border: 1px solid var(--line);
  border-radius: var(--radius-sm);
  background: var(--panel);
  color: var(--text);
  font: inherit;
  font-size: var(--fs-label);
}

.filter-bar {
  display: flex;
  flex-wrap: wrap;
  gap: 8px;
  padding: 8px 12px;
  border-bottom: 1px solid var(--line);
}

.filter-bar .chip {
  cursor: pointer;
}

.value.link {
  color: var(--accent);
  cursor: pointer;
}

.value.link:hover {
  text-decoration: underline;
}

/* 详情里的标签/演员/导演: 可点的胶囊, 点是给列表加筛选条件 */
.detail-chips {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 8px;
  padding: 0 0 12px;
  border-bottom: 1px solid var(--line);
}

.detail-chips .chip-label {
  min-width: 88px;
  font-size: var(--fs-label);
}

.detail-chips .chip {
  min-height: 44px;
  padding: 0 16px;
  cursor: pointer;
  border-color: var(--line-strong);
  color: var(--text);
  font-size: var(--fs-body);
}

/* 页码输入框: 和翻页按钮同高, 窄到只放几位数字 */
.page-input {
  width: 46px;
  padding: 4px 8px;
  border: 1px solid var(--line);
  border-radius: var(--radius-sm);
  background: var(--panel);
  color: var(--text);
  font: inherit;
  font-size: var(--fs-label);
  text-align: center;
}

/* 演员名是可点的: 点了就把列表过滤到这个人 */
.actor {
  background: none;
  border: none;
  padding: 0 4px;
  color: var(--accent);
  font: inherit;
  font-size: var(--fs-label);
  cursor: pointer;
}

.actor:hover {
  text-decoration: underline;
}

.chip {
  display: inline-flex;
  align-items: center;
  gap: 4px;
  padding: 4px 12px;
  border: 1px solid var(--accent);
  border-radius: 999px;
  background: none;
  color: var(--accent);
  font-size: var(--fs-label);
  cursor: pointer;
}

.chip:hover {
  background: var(--panel-3);
}

/* 进行中的筛选: 反色, 一眼看出列表被条件限住了 */
.chip.on {
  background: var(--accent);
  color: var(--on-accent);
}

.banner {
  margin: 0 20px;
  padding: 8px 12px;
  border: 1px solid var(--line-strong);
  border-radius: var(--radius-sm);
  background: var(--panel);
  color: var(--warn);
  font-size: var(--fs-label);
}

.banner code {
  font-family: ui-monospace, monospace;
  color: var(--warn);
}

.body {
  display: flex;
  flex: 1;
  min-height: 0;
}

.side {
  width: 240px;
  flex: none;
  border-right: 1px solid var(--line);
  padding: 12px;
  display: flex;
  flex-direction: column;
  gap: 12px;
  overflow: auto;
}

.side-head {
  display: flex;
  justify-content: space-between;
  align-items: center;
  font-size: var(--fs-label);
  color: var(--muted);
}

.libs {
  list-style: none;
  margin: 0;
  padding: 0;
  display: flex;
  flex-direction: column;
  /* 让位位移要减去这个 gap, 所以必须是个变量 */
  --lib-gap: 4px;
  gap: var(--lib-gap);
}

.libs button {
  width: 100%;
  text-align: left;
  display: flex;
  flex-direction: column;
  gap: 4px;
  padding: 8px 12px;
  border-radius: var(--radius-sm);
  border: 1px solid transparent;
  background: transparent;
  color: var(--text);
  cursor: pointer;
}

/* 只给"库行"上底色。写成 .libs li.active button 会把行内的动作按钮也染上,
   改名输入旁边的 ✓ / ✕ 就会跟着变成一整块灰底 */
.libs li.active .lib {
  background: var(--panel-2);
  border-color: var(--line-strong);
}

.libs small {
  color: var(--muted);
  font-family: ui-monospace, monospace;
  font-size: var(--fs-label);
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.actions {
  display: flex;
  flex-direction: column;
  gap: 8px;
}

/* 主按钮撑满侧栏宽度, 是这一屏唯一的行动号召 */
.actions .primary {
  width: 100%;
  padding: 8px 12px;
  font-weight: 600;
}

.more summary {
  font-size: var(--fs-label);
  color: var(--muted);
  cursor: pointer;
  padding: 4px 2px;
  border-radius: var(--radius-sm);
  list-style: none;
}

.more summary::-webkit-details-marker {
  display: none;
}

.more summary::before {
  content: "▸ ";
}

.more[open] summary::before {
  content: "▾ ";
}

.more summary:hover,
.more summary:focus-visible {
  color: var(--text);
}

.more-list {
  display: flex;
  flex-direction: column;
  gap: 8px;
  margin-top: 8px;
}

.sources {
  font-size: var(--fs-label);
  color: var(--muted);
  line-height: 1.8;
}

.sources .ready {
  color: var(--ok);
  margin-right: 8px;
}

.sources .todo {
  color: var(--muted);
  margin-right: 8px;
  text-decoration: line-through;
}

button {
  border-radius: var(--radius-sm);
  border: 1px solid var(--line);
  background: #1e232d;
  color: var(--text);
  padding: 8px 12px;
  font-size: var(--fs-body);
  cursor: pointer;
}

button.primary {
  background: var(--accent);
  border-color: var(--accent);
  color: var(--on-accent);
  font-weight: 600;
}

button.danger {
  background: var(--danger-line);
  border-color: var(--danger-line);
  color: var(--text);
}

button.ghost {
  padding: 4px 12px;
}

button:disabled {
  opacity: 0.45;
  cursor: not-allowed;
}

.main {
  flex: 1;
  min-width: 0;
  display: flex;
  flex-direction: column;
  padding: 12px 20px;
  gap: 12px;
}

.tabs {
  display: flex;
  align-items: center;
  gap: 8px;
  min-width: 0;
  border-bottom: 1px solid var(--line);
  padding-bottom: 8px;
}

/* 左半区独立横向滚动: 详情 tab 再多也只滚动 tab 条, 不挤压右侧搜索与设置 */
.tab-strip {
  display: flex;
  align-items: center;
  gap: 8px;
  flex: 0 1 auto;
  min-width: 0;
  overflow-x: auto;
  overflow-y: hidden;
  scrollbar-width: thin;
}

.tabs > * {
  flex-shrink: 0;
}

.tabs > .tab-strip {
  flex: 0 1 auto;
  min-width: 0;
}

.tabs > .spacer {
  flex: 1 1 8px;
  min-width: 8px;
}

.tab-strip > * {
  flex: 0 0 auto;
}

.tab-strip button {
  white-space: nowrap;
}

.tabs button {
  background: transparent;
  border: 1px solid transparent;
  color: var(--muted);
}

.tabs button.on {
  color: var(--text);
  border-color: var(--line);
  background: var(--panel);
}

.spacer {
  flex: 1;
}

/* 任务页: 当前任务卡片 + 失败清单 */
.running-card {
  margin-bottom: 12px;
  padding: 12px 16px;
  border: 1px solid var(--line);
  border-left: 3px solid var(--accent);
  border-radius: var(--radius-sm);
  background: var(--panel-2);
}

.running-head {
  display: flex;
  align-items: center;
  gap: 8px;
  margin-bottom: 8px;
}

.running-card .task-bar {
  margin: 0;
}

.task-open {
  background: var(--panel-2);
}

.task-detail td {
  padding: 0 12px 12px;
  background: var(--panel-2);
}

.failure-list {
  margin: 0;
  padding-left: 16px;
  display: flex;
  flex-direction: column;
  gap: 4px;
  font-size: var(--fs-label);
}

.failure-list li {
  display: flex;
  gap: 8px;
  align-items: baseline;
}

.fail-reason {
  color: var(--danger);
}

/* 同步 NFO 面板: 清单要能滚, 失败要能标红 */
.nfo-modal {
  position: fixed;
  inset: 0;
  z-index: 60;
  display: flex;
  align-items: center;
  justify-content: center;
  padding: 32px;
  background: rgba(8, 10, 14, 0.86);
}

.nfo-modal-body {
  display: flex;
  flex-direction: column;
  gap: 12px;
  width: min(760px, 100%);
  max-height: min(80vh, 720px);
  padding: 16px;
  border: 1px solid var(--line);
  border-radius: var(--radius-md);
  background: var(--panel);
  box-shadow:
    0 1px 2px rgba(0, 0, 0, 0.4),
    0 16px 48px rgba(0, 0, 0, 0.42);
}

.nfo-modal-body header,
.nfo-modal-body footer {
  display: flex;
  align-items: center;
  gap: 8px;
}

.nfo-modal-body footer {
  justify-content: flex-end;
  padding-top: 4px;
}

.nfo-modal-body .summary {
  margin: 0;
  font-size: var(--fs-body);
}

.nfo-filters {
  display: flex;
  gap: 8px;
}

.nfo-list {
  flex: 1;
  overflow: auto;
  margin: 0;
  padding: 0;
  list-style: none;
  border-top: 1px solid var(--line);
}

.nfo-list li {
  padding: 8px 0;
  border-bottom: 1px solid var(--line);
}

.nfo-line {
  display: flex;
  gap: 8px;
  align-items: baseline;
  font-size: var(--fs-label);
}

.nfo-action {
  color: var(--text-faint);
}

.nfo-changes {
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  max-width: 420px;
}

.nfo-path {
  color: var(--text-faint);
  font-size: var(--fs-label);
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

/* 建库前的域选择: 三个选项各带一句"它会怎么处理文件" */
.lib-menu {
  position: absolute;
  top: 44px;
  right: 12px;
  z-index: 20;
  display: grid;
  gap: 2px;
  padding: 8px;
  min-width: 232px;
  border: 1px solid var(--line);
  border-radius: 12px;
  background: var(--panel);
  box-shadow: 0 12px 28px rgb(0 0 0 / 40%);
}

.lib-menu button {
  display: grid;
  gap: 2px;
  padding: 8px;
  border: 0;
  border-radius: 8px;
  background: none;
  color: var(--text);
  text-align: left;
  cursor: pointer;
}

.lib-menu button:hover {
  background: var(--panel-2);
}

.lib-menu small {
  color: var(--text-faint);
}

.badge.accent {
  color: var(--accent);
  border-color: color-mix(in srgb, var(--accent) 40%, transparent);
}

.ep-badge {
  margin-left: 8px;
  font-variant-numeric: tabular-nums;
}

/* 影视条目的季/集: 跨满详情页两栏, 每季一张卡片, 集在卡片里排网格 */
.detail-episodes {
  grid-column: 1 / -1;
  margin-top: 8px;
  padding-top: 24px;
  border-top: 1px solid var(--line);
}

.episodes-head {
  display: flex;
  align-items: baseline;
  gap: 12px;
  flex-wrap: wrap;
  margin-bottom: 16px;
}

.episodes-head h3 {
  margin: 0;
  font-size: var(--fs-section);
  font-weight: 600;
}

.season-title {
  margin: 0 0 8px;
  color: var(--text-faint);
  font-size: var(--fs-label);
}

.season-groups {
  display: grid;
  gap: 16px;
}

.season-group {
  padding: 16px;
  border: 1px solid var(--line);
  border-radius: var(--radius-md);
  background: var(--panel);
}

.detail-episodes ul {
  margin: 0;
  padding: 0;
  list-style: none;
  display: grid;
  grid-template-columns: repeat(auto-fill, minmax(260px, 1fr));
  gap: 4px 16px;
}

.detail-episodes li {
  display: flex;
  gap: 8px;
  align-items: baseline;
  padding: 8px 0;
  border-bottom: 1px solid var(--line);
  font-size: var(--fs-body);
}

.detail-episodes li.missing .ep-title {
  color: var(--text-faint);
}

.ep {
  color: var(--text-faint);
  font-variant-numeric: tabular-nums;
}

.ep-title {
  flex: 1;
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

/* 缺集标记不能被挤成竖排 (flex 容器里没有 nowrap 就会一个字一行) */
.detail-episodes li > .warn {
  flex: none;
  white-space: nowrap;
  font-size: var(--fs-label);
}

/* 建议列: 片名 + 年份 + 把握标签, 一行放得下就一行 */
.nowrap {
  white-space: nowrap;
}

/* 候选单元格: 名字一行 + 元信息一行; 限宽让动作按钮始终在屏幕内 */
.pane td.path-cell {
  max-width: 460px;
}

.cand-name {
  display: flex;
  gap: 8px;
  align-items: center;
  min-width: 0;
  overflow: hidden;
  white-space: nowrap;
  text-overflow: ellipsis;
}

.cand-name .badge {
  flex: none;
  margin-left: 0;
  padding: 2px 8px;
}

.cand-meta {
  font-size: var(--fs-label);
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
}

/* 影视目录名可能很长 (发布组前缀 + 季 + 画质), 限宽 + 省略号, 完整路径走 title */
.pane td.path-cell {
  max-width: 300px;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

/* td 不能当 flex 容器: 会让整行变成两行高。内层用 inline-flex 就够 */
td.suggest-cell {
  white-space: nowrap;
  font-size: var(--fs-label);
}

.suggest-line {
  display: inline-flex;
  gap: 8px;
  align-items: baseline;
}

.suggest-cell .badge {
  margin-left: 0;
  padding: 2px 8px;
}

.kind-filter {
  display: flex;
  gap: 4px;
  align-items: center;
}

.kind-filter .chip {
  cursor: pointer;
}

.bind-more {
  display: flex;
  gap: 8px;
  align-items: center;
  margin-top: 8px;
}

.bind-more button {
  min-height: 44px;
  padding: 8px 16px;
}

.badge.warn {
  color: var(--warn);
  border-color: color-mix(in srgb, var(--warn) 40%, transparent);
}

/* 勾选后的动作条: 贴在表格下方, 不浮在内容上遮挡 */
.bind-bar {
  position: sticky;
  bottom: 0;
  display: flex;
  gap: 8px;
  align-items: center;
  margin-top: 8px;
  padding: 12px 16px;
  border: 1px solid var(--line-strong);
  border-radius: var(--radius-sm);
  background: var(--panel-2);
  font-size: var(--fs-label);
  box-shadow: 0 -8px 24px rgb(0 0 0 / 32%), 0 2px 8px rgb(0 0 0 / 24%);
}

.bind-bar .primary {
  min-height: 44px;
  padding: 8px 16px;
}

.bind-bar button:not(.primary) {
  min-height: 44px;
  padding: 8px 12px;
}

.reveal-menu {
  position: absolute;
  top: calc(100% + 4px);
  right: 0;
  z-index: 30;
  display: grid;
  gap: 4px;
  max-width: 420px;
  padding: 8px;
  border: 1px solid var(--line);
  border-radius: var(--radius-lg);
  background: var(--panel-2);
  box-shadow: 0 12px 28px rgb(0 0 0 / 40%);
}

.reveal-menu p {
  margin: 0 0 4px;
  font-size: var(--fs-label);
}

.reveal-menu button {
  display: grid;
  gap: 2px;
  min-height: 44px;
  padding: 8px;
  border: 1px solid transparent;
  border-radius: 8px;
  background: none;
  color: var(--text);
  text-align: left;
  cursor: pointer;
}

.reveal-menu button:hover {
  border-color: var(--line-strong);
  background: var(--panel-3);
}

.reveal-menu strong {
  font-size: var(--fs-label);
  font-weight: 500;
  overflow-wrap: anywhere;
}

.item-dirs {
  margin-bottom: 8px;
}

.item-dir {
  display: flex;
  gap: 8px;
  align-items: center;
  font-size: var(--fs-label);
  padding: 4px 0;
}

.item-dir .mono {
  max-width: 40%;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.item-dir input {
  width: 56px;
  height: 44px;
  padding: 0 8px;
}

.item-dir button {
  min-height: 44px;
  padding: 4px 12px;
  font-size: var(--fs-label);
}

.detail-local {
  display: flex;
  gap: 12px;
  align-items: center;
  flex-wrap: wrap;
  font-size: var(--fs-body);
  padding: 12px;
  border: 1px solid var(--line);
  border-radius: var(--radius-md);
  background: var(--panel);
}

.bind-season {
  display: flex;
  gap: 8px;
  align-items: center;
  font-size: var(--fs-label);
}

.bind-season input {
  width: 64px;
  height: 44px;
  padding: 0 8px;
}

/* 手动加入: 标题要占满整行, 动作按钮靠右 */
.local-title {
  display: flex;
  gap: 8px;
  align-items: center;
  font-size: var(--fs-label);
}

.local-title input {
  flex: 1;
}

.local-actions {
  display: flex;
  gap: 8px;
  justify-content: flex-end;
}

/* 绑定面板: 借 lightbox 的遮罩, 自己是一张宽卡片 */
.bind-modal {
  display: grid;
  gap: 8px;
  width: min(560px, 92vw);
  max-height: 82vh;
  padding: 16px;
  border: 1px solid var(--line);
  border-radius: 12px;
  background: var(--panel);
  box-shadow: 0 24px 64px rgb(0 0 0 / 45%), 0 2px 8px rgb(0 0 0 / 30%);
  overflow: auto;
}

.bind-modal header {
  display: flex;
  align-items: center;
}

.bind-kind {
  display: flex;
  gap: 8px;
  align-items: center;
  font-size: var(--fs-label);
}

.bind-kind button {
  padding: 2px 8px;
  border: 1px solid var(--line);
  border-radius: 999px;
  background: none;
  color: var(--text-faint);
  font-size: var(--fs-label);
  cursor: pointer;
}

.bind-kind button.on {
  border-color: var(--accent);
  color: var(--accent);
}

.bind-search {
  display: flex;
  gap: 8px;
}

.bind-search input {
  flex: 1;
}

.bind-hits {
  margin: 0;
  padding: 0;
  list-style: none;
  display: grid;
  gap: 4px;
}

.bind-hits button {
  display: grid;
  gap: 2px;
  width: 100%;
  padding: 8px 12px;
  border: 1px solid var(--line);
  border-radius: 8px;
  background: var(--panel-2);
  color: var(--text);
  text-align: left;
  cursor: pointer;
}

.bind-hits button:hover {
  border-color: var(--accent);
}

/* 未识别树 (只有影视库用): 目录一行, 文件缩进一行。
   两层都给动作, 所以行本身不整体可点 —— 免得点目录名误触"绑整个目录" */
.tree {
  list-style: none;
  margin: 0;
  padding: 0 0 16px;
  overflow: auto;
}

.tree-dir + .tree-dir {
  border-top: 1px solid var(--line);
}

.tree-row {
  display: flex;
  gap: 8px;
  align-items: center;
  min-height: 48px;
  padding: 8px 16px;
}

.tree-row:hover {
  background: var(--panel-2);
}

.tree-files {
  list-style: none;
  margin: 0;
  padding: 0;
  background: var(--panel-3);
}

.tree-row.is-file {
  min-height: 44px;
  padding: 4px 16px 4px 48px;
  font-size: var(--fs-label);
}

.tree-caret {
  flex: none;
  display: grid;
  place-items: center;
  width: 24px;
  height: 24px;
  padding: 0;
  border: 0;
  border-radius: var(--radius-xs);
  background: none;
  color: var(--text-faint);
  font-size: var(--fs-label);
  cursor: pointer;
}

.tree-caret:hover {
  background: var(--panel-3);
  color: var(--text);
}

/* 文件行没有折叠箭头, 但占同样的位置才算对齐 */
.tree-caret.is-ghost {
  visibility: hidden;
}

.tree-pick {
  flex: none;
  width: 16px;
  height: 16px;
}

.tree-label {
  flex: 1;
  min-width: 0;
  display: grid;
  gap: 2px;
}

.tree-name {
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.tree-search {
  width: 200px;
  min-height: 44px;
}

.tree-more,
.tree-empty {
  padding: 8px 16px;
  font-size: var(--fs-label);
}

.tree-empty {
  padding: 24px 16px;
}

/* 行内可点的统计数字: 比 chip 轻, 不跟主按钮抢注意力 */
.link {
  padding: 0;
  border: 0;
  background: none;
  color: var(--text-faint);
  font-size: inherit;
  text-decoration: underline;
  text-decoration-color: var(--line);
  text-underline-offset: 3px;
  cursor: pointer;
}

.link:hover {
  color: var(--text);
}

.link.on {
  color: var(--accent);
  text-decoration-color: currentColor;
}

.exhausted-hint {
  margin: 0 16px 8px;
  font-size: var(--fs-label);
  line-height: 1.6;
}

/* 一致性提醒: 一条色条就够, 别跟错误提示抢注意力 */
.nfo-hint {
  display: flex;
  align-items: center;
  gap: 8px;
  margin: 8px 16px 0;
  padding: 8px 12px;
  border-left: 3px solid var(--accent);
  border-radius: var(--radius-xs);
  background: var(--panel-2);
  color: var(--text-faint);
  font-size: var(--fs-label);
}

.nfo-hint .chip {
  margin-left: auto;
}

.st-running,
.st-queued {
  color: var(--warn);
}
.st-cancelled {
  color: var(--text-faint);
}
.st-done {
  color: var(--ok);
}
.st-interrupted,
.st-failed {
  color: var(--danger);
}

.progress {
  font-family: ui-monospace, monospace;
  font-size: var(--fs-label);
  color: var(--warn);
  max-width: 320px;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.pane {
  flex: 1;
  min-height: 0;
  overflow: auto;
}

.pane.items {
  display: flex;
  flex-direction: column;
  gap: 8px;
  /* 筛选抽屉相对它定位: 抽屉盖在列表上, 不把内容挤窄 */
  position: relative;
}

/* 详情 tab 的内容区: 让 .detail-page 自己滚动, 外面不再多一层滚动条 */
.pane.detail-pane {
  display: flex;
  flex-direction: column;
  overflow: hidden;
}

.detail-loading {
  margin: 24px;
}

/* ---------- 筛选: 入口按钮 / 已选条件行 / 抽屉 ---------- */
.filter-trigger {
  display: inline-flex;
  align-items: center;
  gap: 8px;
  height: 32px;
  padding: 0 12px;
  border: 1px solid var(--line-strong);
  border-radius: var(--radius-sm);
  background: var(--panel);
  color: var(--text);
}

.filter-trigger:hover {
  background: var(--panel-2);
}

.filter-trigger.open {
  border-color: var(--accent);
  background: var(--panel-2);
}

.filter-trigger .count {
  display: inline-grid;
  place-items: center;
  min-width: 18px;
  height: 18px;
  padding: 0 4px;
  border-radius: var(--radius-pill);
  background: var(--accent);
  color: var(--on-accent);
  font-size: var(--fs-label);
  font-weight: 600;
}

/* 已选条件: 每条都可点(取消), 不在抽屉里也能一眼看到列表被什么限住了 */
.picked-row {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 8px;
  padding: 0 20px;
}

.picked-label,
.picked-total {
  color: var(--text-faint);
  font-size: var(--fs-label);
}

.picked-total {
  margin-left: auto;
}

.cond {
  display: inline-flex;
  align-items: center;
  gap: 8px;
  height: 28px;
  padding: 0 8px 0 12px;
  border: 1px solid var(--accent);
  border-radius: var(--radius-pill);
  background: none;
  color: var(--text);
  font-size: var(--fs-label);
}

.cond:hover {
  background: var(--panel-2);
}

.cond-key {
  color: var(--accent);
}

.cond-x {
  color: var(--muted);
}

.filter-scrim {
  position: absolute;
  inset: 0;
  z-index: 5;
  background: rgba(15, 17, 21, 0.55);
}

.filter-drawer {
  position: absolute;
  top: 0;
  right: 0;
  bottom: 0;
  z-index: 6;
  display: flex;
  flex-direction: column;
  width: 384px;
  max-width: 100%;
  background: var(--panel);
  border-left: 1px solid var(--line);
  box-shadow: 0 0 24px rgba(0, 0, 0, 0.35);
}

.drawer-head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  padding: 16px 20px;
  border-bottom: 1px solid var(--line);
}

.drawer-head h2 {
  margin: 0;
  font-size: var(--fs-section);
  font-weight: 600;
}

.icon-btn {
  width: 32px;
  height: 32px;
  border: 1px solid var(--line);
  border-radius: var(--radius-sm);
  background: none;
  color: var(--muted);
}

.icon-btn:hover {
  background: var(--panel-2);
  color: var(--text);
}

.drawer-body {
  flex: 1;
  overflow: auto;
  padding: 4px 20px 16px;
}

.drawer-group {
  padding: 16px 0;
  border-bottom: 1px solid var(--line);
}

.drawer-group:last-child {
  border-bottom: none;
}

.group-head {
  display: flex;
  align-items: baseline;
  justify-content: space-between;
  margin-bottom: 12px;
}

.group-head h3 {
  margin: 0;
  font-size: var(--fs-label);
  font-weight: 600;
  color: var(--muted);
  letter-spacing: 0.04em;
}

.group-head .hint {
  color: var(--text-faint);
  font-size: var(--fs-label);
}

.chips {
  display: flex;
  flex-wrap: wrap;
  gap: 8px;
}

.opt {
  display: inline-flex;
  align-items: center;
  gap: 8px;
  height: 32px;
  padding: 0 12px;
  border: 1px solid var(--line);
  border-radius: var(--radius-pill);
  background: none;
  color: var(--text);
  font-size: var(--fs-label);
}

.opt:hover {
  background: var(--panel-2);
  border-color: var(--line-strong);
}

.opt .n {
  color: var(--text-faint);
}

.opt.on {
  border-color: var(--accent);
  background: color-mix(in srgb, var(--accent) 16%, transparent);
}

.opt.on .n {
  color: var(--accent);
}

.search-inline {
  width: 100%;
  height: 32px;
  margin-bottom: 12px;
  padding: 0 12px;
  border: 1px solid var(--line);
  border-radius: var(--radius-sm);
  background: var(--panel-2);
  color: var(--text);
  font-size: var(--fs-label);
}

.search-inline::placeholder {
  color: var(--text-faint);
}

.drawer-foot {
  display: flex;
  align-items: center;
  gap: 12px;
  padding: 16px 20px;
  border-top: 1px solid var(--line);
}

.drawer-foot .foot-count {
  margin-right: auto;
  color: var(--text-faint);
  font-size: var(--fs-label);
}

.drawer-foot .primary {
  height: 32px;
  padding: 0 16px;
  border: 1px solid var(--accent);
  border-radius: var(--radius-sm);
  background: var(--accent);
  color: var(--on-accent);
  font-size: var(--fs-label);
  font-weight: 600;
}

.drawer-foot .ghost {
  height: 32px;
  padding: 0 12px;
  border: 1px solid var(--line);
  border-radius: var(--radius-sm);
  background: none;
  color: var(--muted);
  font-size: var(--fs-label);
}

.drawer-foot .ghost:hover:not(:disabled) {
  background: var(--panel-2);
  color: var(--text);
}

.toolbar {
  display: flex;
  align-items: center;
  gap: 8px;
  flex-wrap: wrap;
  font-size: var(--fs-body);
}

/* 条目页的工具栏是"两行", 其它页仍是一行 —— 写在 .toolbar 上会把未识别页
   的上一页/下一页拉成两条横贯整屏的大按钮。 */
.pane.items > .toolbar {
  flex-direction: column;
  align-items: stretch;
  gap: 8px;
}

.toolbar-row {
  display: flex;
  align-items: center;
  gap: 8px;
  flex-wrap: wrap;
}

/* 工具栏里的文字一律不折行: 挤不下就换行到下一行, 而不是压成竖排 */
.toolbar-row button,
.toolbar-row .nowrap {
  white-space: nowrap;
  flex: none;
}

.toolbar-row .spacer {
  flex: 1 1 0;
  min-width: 8px;
}

/* 未识别页: 路径列吃掉剩余宽度, 但给大小和按钮留位置 */
.pane:not(.items) table td.mono:first-child {
  max-width: 60vw;
  overflow: hidden;
  text-overflow: ellipsis;
}

.row-actions {
  display: flex;
  gap: 8px;
  justify-content: flex-end;
}

.row-actions button {
  padding: 4px 8px;
  font-size: var(--fs-label);
}

.split {
  flex: 1;
  min-height: 0;
  display: flex;
  gap: 12px;
}

.list {
  flex: 1;
  min-width: 0;
  overflow: auto;
}

/* ── 视图切换: 两个 icon, 选中态只用颜色区分, 不抢筛选栏的注意力 ── */
.view-switch {
  display: inline-flex;
  flex: 0 0 auto;
  border: 1px solid var(--line-strong);
  border-radius: var(--radius-sm);
  overflow: hidden;
}

.view-switch button {
  display: inline-flex;
  align-items: center;
  gap: 4px;
  padding: 4px 12px;
  border: none;
  border-radius: 0;
  background: var(--panel-2);
  color: var(--text-faint);
  font-size: var(--fs-label);
  line-height: 1.6;
  cursor: pointer;
  transition:
    background 160ms var(--ease),
    color 160ms var(--ease);
}

.view-switch button + button {
  border-left: 1px solid var(--line-strong);
}

.view-switch button:hover {
  color: var(--text);
}

.view-switch button.on {
  background: color-mix(in srgb, var(--accent) 18%, var(--panel-2));
  color: var(--accent);
}

/* 标签文字在窄窗口下先让位: 两个图标本身已经能认出是列表 / 网格 */
@media (max-width: 1100px) {
  .view-switch button span {
    display: none;
  }
}

/* ── 海报墙 ──
   列宽 150px 是个折中: 再窄海报里的脸就糊了, 再宽 1280 窗口只能放 4 列。
   1920 约 7 列 / 1280 约 5 列, 靠 auto-fill 自己算, 不堆断点。 */
.poster-wall {
  display: grid;
  grid-template-columns: repeat(auto-fill, minmax(150px, 1fr));
  gap: 12px;
  align-content: start;
  padding: 4px;
}

.poster-card {
  position: relative;
  border-radius: var(--radius-md);
  transition:
    transform 200ms var(--ease),
    box-shadow 200ms var(--ease);
}

.poster-card:hover {
  transform: translateY(-2px);
}

.poster-card.active .poster-open {
  outline: 2px solid var(--accent);
  outline-offset: -2px;
}

/* 已勾选要能一眼看出来 —— 不然滑到第二屏就忘了自己选过哪几张 */
.poster-card.picked .poster-open {
  outline: 2px solid var(--accent);
  outline-offset: -2px;
}

.poster-card.picked .poster-pick {
  opacity: 1;
}

.poster-open {
  position: relative;
  display: block;
  width: 100%;
  /* 2:3 是电影 / 剧集海报的标准比例; 不硬定会让不同尺寸的图把网格撑错位 */
  aspect-ratio: 2 / 3;
  padding: 0;
  border: 1px solid var(--line);
  border-radius: var(--radius-md);
  background: var(--panel-2);
  overflow: hidden;
  cursor: pointer;
  transition: border-color 200ms var(--ease);
}

.poster-card:hover .poster-open {
  border-color: var(--line-strong);
}

.poster-open img {
  display: block;
  width: 100%;
  height: 100%;
  object-fit: cover;
  /* 库里现成的图尺寸不一, 给个底色免得加载中闪白 */
  background: var(--panel-2);
}

/* 没图: 标题首字 + 面板色。刻意不画灰色占位图标 —— 那看起来像加载失败 */
.poster-blank {
  position: absolute;
  inset: 0;
  display: grid;
  place-items: center;
  font-size: clamp(28px, 9vw, 44px);
  font-weight: 600;
  color: var(--text-faint);
  background: linear-gradient(160deg, var(--panel-3), var(--panel));
}

/* 底部渐变: 标题要能压在图上看清, 又不把整张海报罩暗 */
.poster-shade {
  position: absolute;
  inset: 0;
  background: linear-gradient(to top, rgba(15, 17, 21, 0.94) 0%, rgba(15, 17, 21, 0.55) 22%, transparent 52%);
  pointer-events: none;
}

.poster-caption {
  position: absolute;
  left: 8px;
  right: 8px;
  bottom: 8px;
  display: flex;
  flex-direction: column;
  gap: 2px;
  text-align: left;
  pointer-events: none;
}

/* 标题最多两行: 一行截断会把系列名全砍掉, 三行又盖住大半张海报 */
.poster-title {
  display: -webkit-box;
  -webkit-line-clamp: 2;
  line-clamp: 2;
  -webkit-box-orient: vertical;
  overflow: hidden;
  color: var(--text);
  font-size: var(--fs-label);
  line-height: 1.35;
  text-shadow: 0 1px 2px rgba(0, 0, 0, 0.6);
}

.poster-sub {
  color: var(--text-faint);
  font-size: 12px;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

/* 角标竖排成一列放在左上。以前每个角标各自 absolute 定坐标, 加一个"破解"就和右上角的
   收藏星标撞在一起了 —— 现在只有这一列的位置是固定的, 里面有几个就排几个。 */
.poster-badges {
  position: absolute;
  top: 8px;
  left: 8px;
  display: flex;
  flex-direction: column;
  align-items: flex-start;
  gap: 6px;
  pointer-events: none;
}

.poster-ep,
.poster-type,
.poster-cracked,
.poster-lock {
  margin: 0;
  padding: 2px 8px;
  border-radius: var(--radius-pill);
  font-size: 12px;
  line-height: 1.4;
  background: rgba(15, 17, 21, 0.78);
  border: 1px solid var(--line-strong);
  color: var(--text);
  pointer-events: none;
}

.poster-ep {
  color: var(--muted);
}

/* 集数对不上时它是唯一还能提醒人的地方 */
.poster-ep.warn {
  color: var(--warn);
  border-color: color-mix(in srgb, var(--warn) 45%, transparent);
}

.poster-type {
  color: var(--text-faint);
}

.poster-cracked {
  color: var(--warn);
  border-color: color-mix(in srgb, var(--warn) 45%, transparent);
}

.poster-pick {
  position: absolute;
  top: 8px;
  left: 8px;
  display: grid;
  place-items: center;
  width: 22px;
  height: 22px;
  border-radius: var(--radius-xs);
  background: rgba(15, 17, 21, 0.8);
  border: 1px solid var(--line-strong);
  opacity: 0;
  transition: opacity 160ms var(--ease);
  cursor: pointer;
}

.poster-card:hover .poster-pick,
.poster-pick:focus-within {
  opacity: 1;
}

/* 默认复选框只有 13px 见方, 在两指宽的海报角上很难点中。
   不给死尺寸, 用 scale 放大视觉与命中区 —— label 本身是 22px 的点击面,
   点 label 任意位置都会转发给 input。 */
.poster-pick input {
  margin: 0;
  cursor: pointer;
  transform: scale(1.35);
  accent-color: var(--accent);
}

@media (prefers-reduced-motion: reduce) {
  .poster-card,
  .poster-open {
    transition: none;
  }
  .poster-card:hover {
    transform: none;
  }
}

/* 进度条: 2px, 只在前景任务进行时出现, 不抢注意力 */
.task-bar {
  height: 2px;
  margin: 0 20px;
  border-radius: var(--radius-pill);
  background: var(--line);
  overflow: hidden;
}

.task-bar-fill {
  display: block;
  height: 100%;
  background: var(--accent);
  transition: width 200ms var(--ease);
}

/* 骨架屏: 首屏与扫描中代替空列表, 避免"正在扫却显示没有条目" */
.skeleton {
  display: flex;
  flex-direction: column;
  gap: 8px;
  padding: 16px;
}

.skeleton-row {
  display: block;
  height: 44px;
  border-radius: var(--radius-sm);
  background: linear-gradient(90deg, var(--panel) 0%, var(--panel-2) 50%, var(--panel) 100%);
  background-size: 200% 100%;
  animation: shimmer 1.4s var(--ease) infinite;
}

@keyframes shimmer {
  from {
    background-position: 200% 0;
  }
  to {
    background-position: -200% 0;
  }
}

/* 减弱动效偏好: 骨架不闪, 进度条不补间 */
@media (prefers-reduced-motion: reduce) {
  .skeleton-row {
    animation: none;
  }
  .task-bar-fill,
  tbody tr {
    transition: none;
  }
}

.skeleton-hint {
  margin: 8px 0 0;
  text-align: center;
  font-size: var(--fs-label);
  color: var(--muted);
}

.empty {
  height: 100%;
  min-height: 240px;
  display: flex;
  flex-direction: column;
  align-items: center;
  justify-content: center;
  gap: 12px;
  padding: 24px;
  text-align: center;
}

.empty p {
  margin: 0;
  font-size: var(--fs-body);
  color: var(--muted);
}

.empty .hint {
  font-size: var(--fs-label);
  max-width: 36ch;
}

table {
  width: 100%;
  /* 打开详情面板后表格区只剩一半宽度: 给它一条底线, 让它横向滚动, 而不是把列压到两三个字宽 */
  min-width: 620px;
  border-collapse: collapse;
  font-size: var(--fs-body);
}

th {
  text-align: left;
  color: var(--muted);
  font-weight: 500;
  font-size: var(--fs-label);
  padding: 8px;
  border-bottom: 1px solid var(--line);
  position: sticky;
  top: 0;
  background: var(--bg);
}


/* ---- 交互状态: 之前 hover/disabled/focus 一个都没有 ---- */
button:hover:not(:disabled) {
  border-color: #3a455c;
  background: #232935;
}

button:active:not(:disabled) {
  transform: translateY(1px);
}

button:disabled {
  opacity: 0.42;
  cursor: not-allowed;
}

button:focus-visible,
input:focus-visible,
select:focus-visible,
summary:focus-visible {
  outline: 3px solid var(--accent);
  outline-offset: 2px;
}

tbody tr {
  cursor: pointer;
  transition: background 120ms var(--ease);
}

tbody tr:hover {
  background: var(--panel);
}

tbody tr.active {
  background: var(--panel-2);
  box-shadow: inset 2px 0 0 var(--accent);
}

td {
  padding: 8px;
  border-bottom: 1px solid rgba(255, 255, 255, 0.03);
  max-width: 320px;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

/* 标题这类长文本: 允许折两行, 鼠标悬停看完整内容 */
/* 番号格: 番号 + 类型小徽标, 省掉一整个「类型」列 */
/* 表头即排序开关: 保持表头的克制, 只在 hover 时提示可点 */
th .sort {
  display: inline-flex;
  align-items: center;
  gap: 4px;
  padding: 0;
  border: none;
  background: none;
  color: inherit;
  font: inherit;
  font-weight: 500;
  cursor: pointer;
}

th .sort:hover {
  color: var(--text);
}

.sort-arrow {
  font-size: var(--fs-label);
  color: var(--accent);
}

td.num-cell {
  white-space: nowrap;
}

/* 星标: 常驻可见但克制 —— 只靠 hover 出现等于没有。
   未收藏是空心 ☆ 且低对比, 收藏是实心 ★ 用 warn 色, 不用整块背景抢标题的视线。 */
.star {
  margin-right: 6px;
  padding: 0 2px;
  border: none;
  background: none;
  color: var(--muted);
  font-size: 15px;
  line-height: 1;
  cursor: pointer;
  transition: color 160ms var(--ease), transform 160ms var(--ease);
}

.star:hover {
  color: var(--text);
  transform: scale(1.15);
}

.star.on {
  color: var(--warn);
}

/* 海报墙的星标压在右上角: 勾选框在左上角, 两个角各管一件事, 不会点错 */
.poster-fav {
  position: absolute;
  top: 8px;
  right: 8px;
  display: grid;
  place-items: center;
  width: 22px;
  height: 22px;
  padding: 0;
  border-radius: var(--radius-xs);
  border: 1px solid transparent;
  background: rgba(15, 17, 21, 0.72);
  color: var(--muted);
  font-size: 13px;
  line-height: 1;
  cursor: pointer;
  transition: color 160ms var(--ease), border-color 160ms var(--ease);
}

.poster-fav:hover {
  color: var(--text);
  border-color: var(--line-strong);
}

.poster-fav.on {
  color: var(--warn);
}

.num-cell .type-badge {
  margin-left: 8px;
  padding: 2px 8px;
  border: 1px solid var(--line);
  border-radius: var(--radius-pill);
  color: var(--muted);
  font-size: var(--fs-label);
  font-family: ui-sans-serif, system-ui, sans-serif;
}

.num-cell .cracked-badge {
  color: var(--warn);
  border-color: color-mix(in srgb, var(--warn) 45%, transparent);
}

td.title-cell {
  min-width: 240px;
  max-width: 380px;
  white-space: normal;
}

/* 标题下的识别信息: 日期 / 时长 / 标签 / 原文标题, 一行截断, 完整内容看 title */
.title-meta {
  margin-top: 3px;
  font-size: var(--fs-label);
  line-height: 1.4;
  color: var(--text-faint);
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
}

/* 列表封面缩略图: 46×66 (2:3)。找片时先看图认片; 再小看不出人脸, 再大会把标题挤没。 */
.items-table {
  min-width: 680px;
}

th.cover-col,
td.cover-cell {
  width: 46px;
  padding-right: 4px;
}

td.cover-cell {
  max-width: 46px;
  vertical-align: middle;
}

.list-cover {
  display: block;
  width: 46px;
  height: 66px;
  border: 1px solid var(--line);
  border-radius: var(--radius-xs);
  object-fit: cover;
  background: var(--panel-2);
}

.list-cover-blank {
  display: grid;
  place-items: center;
  font-size: 18px;
  font-weight: 600;
  color: var(--text-faint);
  background: linear-gradient(160deg, var(--panel-3), var(--panel));
}

/* 两行截断必须作用在单元格内部: 直接把 td 变成 -webkit-box 会让表格行高错乱 */
.title-line {
  display: flex;
  gap: 8px;
  align-items: baseline;
}

.title-line .title-text {
  min-width: 0;
}

td.title-cell .title-text {
  display: -webkit-box;
  -webkit-box-orient: vertical;
  -webkit-line-clamp: 2;
  overflow: hidden;
  line-height: 1.4;
}

/* 封面按钮只为了让键盘也能打开大图, 视觉上就是那张图 */
.cover-zoom {
  display: block;
  width: 100%;
  padding: 0;
  border: none;
  border-radius: var(--radius-sm);
  background: none;
  cursor: zoom-in;
}

/* 整页详情: 封面默认展示横版「完整展开图」, 切回竖版封面时同一画框里 contain */
.cover-zoom img {
  display: block;
  margin: 0 auto;
  width: auto;
  max-width: 100%;
  max-height: min(64vh, 620px);
  object-fit: contain;
  border-radius: var(--radius-sm);
  /* 两层克制阴影: 让图从画框里"浮"起来一点, 不是贴纸 */
  box-shadow:
    0 1px 2px rgba(0, 0, 0, 0.4),
    0 12px 32px rgba(0, 0, 0, 0.35);
  transition: transform 260ms var(--ease);
}

.detail-page .cover-zoom:hover:not(:disabled) {
  border-color: transparent;
  background: none;
}

.detail-page .cover-zoom:hover:not(:disabled) img {
  transform: scale(1.01);
}

@media (prefers-reduced-motion: reduce) {
  .cover-zoom img {
    transition: none;
  }
  .detail-page .cover-zoom:hover:not(:disabled) img {
    transform: none;
  }
}

.lightbox {
  position: fixed;
  inset: 0;
  z-index: 50;
  display: flex;
  align-items: center;
  justify-content: center;
  padding: 32px;
  background: rgba(8, 10, 14, 0.86);
  animation: lightbox-in 160ms var(--ease);
}

.lightbox img {
  max-width: 100%;
  max-height: 100%;
  border-radius: var(--radius-md);
  box-shadow:
    0 1px 2px rgba(0, 0, 0, 0.45),
    0 24px 64px rgba(0, 0, 0, 0.45);
}

.lightbox-close {
  position: absolute;
  top: 16px;
  right: 16px;
  font-size: var(--fs-section);
}

@keyframes lightbox-in {
  from {
    opacity: 0;
    transform: scale(0.985);
  }
  to {
    opacity: 1;
    transform: scale(1);
  }
}

@media (prefers-reduced-motion: reduce) {
  .lightbox {
    animation: none;
  }
}

.detail-cover {
  display: flex;
  flex-direction: column;
  align-items: center;
  gap: 8px;
  padding: 8px;
  border: 1px solid var(--line);
  border-radius: var(--radius-md);
  background: var(--panel);
}

/* 小海报卡: 不跟 banner 抢大图, 竖版封面保持在看得清的高度 */
.detail-poster .cover-zoom img {
  max-height: min(40vh, 420px);
}

.detail-cover-blank {
  justify-content: center;
  min-height: clamp(200px, 28vh, 320px);
  border-style: dashed;
}

.cover-blank-initial {
  color: var(--line-strong);
  font-size: clamp(40px, 6vw, 72px);
  font-weight: 600;
  line-height: 1;
}

/* 小海报卡下面的次要入口 (放大看完整展开图) */
.detail-mini-action {
  width: 100%;
  min-height: 44px;
  padding: 0 12px;
  border: 1px solid var(--line-strong);
  border-radius: var(--radius-sm);
  background: var(--panel);
  color: var(--text);
  font-size: var(--fs-label);
  cursor: pointer;
}

tbody tr {
  cursor: pointer;
}

tbody tr.active {
  background: var(--panel-2);
}

th.pick,
td.pick {
  width: 32px;
}

.mono {
  font-family: ui-monospace, SFMono-Regular, Menlo, monospace;
  font-size: var(--fs-label);
  font-variant-numeric: tabular-nums;
}

/* ---------------------------------------------------------------- 整页详情 */
/*
 * 详情占满条目内容区 (替换列表/海报墙+工具栏), 不再是挤在右边的 320px 侧栏。
 * 版式: 顶部一条宽幅头图 (banner) 托着返回/标题/动作, 下面两栏 (左小海报 / 右字段),
 * 影视的季/集跨两栏。
 */
.detail-page {
  flex: 1 1 auto;
  min-height: 0;
  display: flex;
  flex-direction: column;
  overflow: auto;
  animation: detail-in 220ms var(--ease);
}

@keyframes detail-in {
  from {
    opacity: 0;
    transform: translateY(8px);
  }
  to {
    opacity: 1;
    transform: none;
  }
}

@media (prefers-reduced-motion: reduce) {
  .detail-page {
    animation: none;
  }
}

/*
 * 详情头图 (banner): 占满详情页宽度的宽幅图, 高度随窗口 clamp。
 * 背景优先用完整展开图 (panoramaUrl), 没有就退回竖版封面并模糊处理, 都没有就是纯色渐变。
 */
.detail-banner {
  position: relative;
  display: flex;
  flex-direction: column;
  justify-content: space-between;
  gap: 16px;
  min-height: clamp(220px, 26vw, 320px);
  padding: 16px 24px 20px;
  box-sizing: border-box;
  overflow: hidden;
  /* 没图时的底: 纯色渐变头部, 不出现空块 */
  background: linear-gradient(135deg, var(--panel-2) 0%, var(--panel) 45%, var(--bg) 100%);
  isolation: isolate;
}

.detail-banner-art {
  position: absolute;
  inset: 0;
  z-index: -1;
}

.detail-banner-img {
  display: block;
  width: 100%;
  height: 100%;
  /* 包装展开图的右半才是正面封面: 焦点偏右, 别把脸裁掉 */
  object-fit: cover;
  object-position: 72% 40%;
}

/* 没有横版展开图: 竖版封面放大模糊当底, 避开 2:3 图直接 cover 裁成一条缝 */
.detail-banner.is-cover-fallback .detail-banner-img {
  object-position: 50% 28%;
  filter: blur(22px) saturate(0.85);
  transform: scale(1.18);
}

/* 遮罩: 左侧暗 (压文字) + 底部渐隐到页面底色 (和下面内容自然接上) */
.detail-banner-scrim {
  position: absolute;
  inset: 0;
  background:
    linear-gradient(90deg, rgb(15 17 21 / 0.86) 0%, rgb(15 17 21 / 0.5) 46%, rgb(15 17 21 / 0.16) 100%),
    linear-gradient(to top, var(--bg) 0%, rgb(15 17 21 / 0.86) 16%, rgb(15 17 21 / 0.32) 48%, rgb(15 17 21 / 0.5) 100%);
}

.detail-banner-top {
  display: flex;
  align-items: center;
  gap: 12px;
  flex-wrap: wrap;
}

.detail-banner-foot {
  display: flex;
  flex-direction: column;
  gap: 8px;
  min-width: 0;
}

/* 返回入口: 图标 + 文案, 44px 触达 (Esc 同样能回去) */
.detail-back {
  display: inline-flex;
  align-items: center;
  gap: 8px;
  min-height: 44px;
  padding: 0 16px;
  border: 1px solid var(--line-strong);
  border-radius: var(--radius-sm);
  /* 头图上的按钮要压得住图: 半透明底 + 毛玻璃 */
  background: color-mix(in srgb, var(--panel) 82%, transparent);
  backdrop-filter: blur(8px);
  color: var(--text);
  font-size: var(--fs-body);
  cursor: pointer;
  transition:
    background 200ms var(--ease),
    border-color 200ms var(--ease),
    color 200ms var(--ease);
}

.detail-page .detail-back:hover:not(:disabled) {
  background: var(--panel-2);
  border-color: var(--accent);
  color: var(--accent);
}

.detail-back-arrow {
  font-size: 16px;
  line-height: 1;
}

.detail-ident {
  display: flex;
  align-items: center;
  gap: 8px;
  flex-wrap: wrap;
  min-width: 0;
}

.detail-page .detail-number {
  margin: 0;
  font-size: clamp(16px, 1.4vw, 20px);
  font-weight: 600;
  letter-spacing: 0.02em;
}

/* banner 上的标题: 这一页的第一眼信息 */
.detail-banner-title {
  margin: 0;
  max-width: 70ch;
  font-size: clamp(22px, 2.6vw, 34px);
  font-weight: 600;
  line-height: 1.2;
  letter-spacing: -0.01em;
  overflow-wrap: anywhere;
  text-shadow: 0 2px 12px rgb(0 0 0 / 0.45);
}

.detail-actions {
  display: flex;
  align-items: center;
  gap: 8px;
  flex-wrap: wrap;
}

.reveal-wrap {
  position: relative;
}

.detail-action {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  min-height: 44px;
  padding: 0 16px;
  border: 1px solid var(--line-strong);
  border-radius: var(--radius-sm);
  /* 头图上的按钮要压得住图: 半透明底 + 毛玻璃 */
  background: color-mix(in srgb, var(--panel) 82%, transparent);
  backdrop-filter: blur(8px);
  color: var(--text);
  font-size: var(--fs-body);
  white-space: nowrap;
}

.detail-action.danger {
  border-color: var(--danger-line);
  background: var(--danger-line);
  color: var(--text);
}

.detail-page .detail-action.danger-ghost:hover:not(:disabled) {
  border-color: var(--danger-line);
  color: var(--danger);
}

.unbind-warn {
  color: var(--warn);
  font-size: var(--fs-label);
  white-space: nowrap;
  text-shadow: 0 1px 2px rgb(0 0 0 / 0.6);
}

.detail-note {
  margin: 12px 24px 0;
  font-size: var(--fs-label);
}

.detail-body {
  display: grid;
  /* 小海报卡只要站住竖版封面的位置 (180–280px), 剩下的宽度都给字段 */
  grid-template-columns: clamp(180px, 22%, 280px) minmax(0, 1fr);
  gap: 24px;
  align-items: start;
  width: 100%;
  max-width: 1360px;
  margin: 0 auto;
  padding: 24px 24px 48px;
  box-sizing: border-box;
}

.detail-visual {
  display: flex;
  flex-direction: column;
  gap: 8px;
  min-width: 0;
}

.detail-info {
  display: flex;
  flex-direction: column;
  gap: 16px;
  min-width: 0;
}

.detail-type {
  display: flex;
  align-items: center;
  gap: 12px;
  flex-wrap: wrap;
  padding: 12px 16px;
  border: 1px solid var(--line);
  border-radius: var(--radius-md);
  background: var(--panel);
  font-size: var(--fs-body);
}

.detail-type select {
  min-height: 44px;
  padding: 0 12px;
  border: 1px solid var(--line-strong);
  border-radius: var(--radius-sm);
  background: var(--panel-2);
  color: var(--text);
  font: inherit;
}

.detail-type .hint {
  font-size: var(--fs-label);
}

/* 字段表: 标签 / 值 / 锁定 / 来源 四列。行高 44px 让锁定按钮可点。 */
.detail-fields {
  list-style: none;
  margin: 0;
  padding: 0;
}

.detail-fields li {
  display: grid;
  grid-template-columns: 88px minmax(0, 1fr) 44px 76px;
  gap: 12px;
  align-items: center;
  min-height: 44px;
  padding: 8px 0;
  border-bottom: 1px solid var(--line);
  font-size: var(--fs-body);
}

.detail-fields li:last-child {
  border-bottom: none;
}

.detail-fields .label {
  color: var(--muted);
  font-size: var(--fs-label);
}

.detail-fields .value {
  /* 详情是"看全"的地方, 长标题/长简介允许折行, 不要再截断 */
  white-space: normal;
  overflow-wrap: anywhere;
  line-height: 1.5;
}

/* 标题已经在 banner 上了; 字段表里的标题行只负责锁定/来源, 用正常字号 */
/* 可筛字段整格可点: 撑满行高, 点击目标是 44px 而不是一行小字 */
.detail-fields .value.link {
  display: flex;
  align-items: center;
  align-self: stretch;
}

/* 可筛字段是个 button: 清掉按钮外观, 只留链接色 + 整行热区 */
.detail-fields button.value.link {
  justify-content: flex-start;
  padding: 0;
  border: none;
  border-radius: 0;
  background: none;
  color: var(--accent);
  font: inherit;
  text-align: left;
  cursor: pointer;
}

.detail-page .detail-fields button.value.link:hover:not(:disabled) {
  border-color: transparent;
  background: none;
}

/* 未锁的字段常态不显示锁图标: 每行一个 🔓 是纯噪音 */
.detail-fields .pin {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  width: 44px;
  height: 44px;
  padding: 0;
  border: 1px solid transparent;
  border-radius: var(--radius-sm);
  background: transparent;
  font-size: var(--fs-body);
  opacity: 0;
  transition:
    opacity 200ms var(--ease),
    background 200ms var(--ease);
}

.detail-fields li:hover .pin,
.detail-fields li:focus-within .pin {
  opacity: 0.6;
}

.detail-fields .pin:hover:not(:disabled) {
  opacity: 1;
  border-color: var(--line-strong);
  background: var(--panel-2);
}

/* 锁住的必须一直看得见 —— 它解释"为什么这个字段重刮也不变" */
.detail-fields li .pin.on {
  opacity: 1;
}

/* 来源: 全页有空间, 常态就标出来 (以前窄侧栏里只能靠悬停) */
.detail-fields .from {
  color: var(--text-faint);
  font-family: ui-monospace, monospace;
  font-size: var(--fs-label);
  text-align: right;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  opacity: 0.8;
  transition: opacity 200ms var(--ease);
}

.detail-fields li:hover .from,
.detail-fields li:focus-within .from {
  opacity: 1;
}

.detail-hint {
  margin: 0;
  font-size: var(--fs-label);
}

@media (prefers-reduced-motion: reduce) {
  .detail-back,
  .detail-fields .pin,
  .detail-fields .from {
    transition: none;
  }
  .detail-page .detail-back:hover:not(:disabled) {
    transform: none;
  }
}

.check {
  display: flex;
  align-items: center;
  gap: 8px;
  color: var(--muted);
  font-size: var(--fs-body);
}

.error {
  margin: 0;
  color: var(--danger);
  font-size: var(--fs-body);
}

.note {
  margin: 0;
  color: var(--ok);
  font-size: var(--fs-body);
}

.lib-config {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 12px;
  padding: 12px;
  border: 1px solid var(--line);
  border-radius: var(--radius-md);
  background: var(--panel);
  margin-bottom: 8px;
  font-size: var(--fs-body);
}

/* 这一行挤了 6 个控件: 1280 窗口下不换行会把「切换」压成竖排、下拉框压成一个字宽。
   靠 flex-wrap + 一个字都不许断, 窄了就换行而不是压字。 */
.lib-config > * {
  flex-shrink: 0;
}

.lib-config > span,
.lib-config > label,
.lib-config > button {
  white-space: nowrap;
}

.lib-config select {
  flex: 1 1 220px;
  min-width: 180px;
}

.lib-config select {
  background: var(--bg);
  color: var(--text);
  border: 1px solid var(--line);
  border-radius: var(--radius-sm);
  padding: 8px;
  font-size: var(--fs-body);
  max-width: 320px;
}

.badge {
  /* 库名后面的角标不许换行: 侧栏窄, "影视" 竖排成两行像坏了 */
  white-space: nowrap;
  font-size: var(--fs-label);
  color: var(--warn);
  border: 1px solid var(--line-strong);
  border-radius: 999px;
  padding: 4px 12px;
  margin-left: 8px;
  vertical-align: middle;
}

.lib-config code,
.note-line code {
  color: var(--text);
  font-family: ui-monospace, monospace;
  font-size: var(--fs-label);
}

.note-line {
  margin: 0 0 12px;
}

.summary {
  font-size: var(--fs-body);
  color: var(--text);
}

.plan {
  list-style: none;
  margin: 0;
  padding: 0;
}

.plan li {
  display: flex;
  gap: 12px;
  align-items: baseline;
  padding: 4px 0;
  border-bottom: 1px solid rgba(255, 255, 255, 0.03);
}

.plan .tag {
  flex: none;
  width: 84px;
  text-align: center;
  border-radius: 999px;
  background: var(--panel-3);
  color: var(--muted);
  font-size: var(--fs-label);
  padding: 4px 0;
}

.plan li[data-action="move"] .tag {
  color: var(--warn);
}

.plan li[data-action="copy-image"] .tag {
  color: var(--ok);
}

/* 整理动作条: 吸在预览页顶部, 计划列表再长也不用滚回去找按钮 */
.progress-line {
  margin: 8px 0 0;
  font-size: var(--fs-label);
}

.apply {
  position: sticky;
  top: 0;
  z-index: 2;
  display: flex;
  align-items: center;
  gap: 12px;
  margin: 8px 0 12px;
  padding: 8px 0;
  background: var(--bg);
}

.warn {
  color: var(--warn);
  font-size: var(--fs-body);
}

.settings h2 {
  font-size: var(--fs-section);
  margin: 16px 0 8px;
  color: var(--text);
}

.settings h2:first-child {
  margin-top: 0;
}

.settings .field {
  display: flex;
  align-items: center;
  gap: 12px;
  margin-bottom: 12px;
}

.settings .field span {
  width: 110px;
  color: var(--muted);
  font-size: var(--fs-body);
}

.settings .field input {
  flex: 1;
  max-width: 420px;
  background: var(--bg);
  border: 1px solid var(--line);
  border-radius: var(--radius-sm);
  padding: 8px 12px;
  color: var(--text);
  font-family: ui-monospace, monospace;
  font-size: var(--fs-body);
}

.settings .row {
  display: flex;
  align-items: center;
  gap: 12px;
  margin: 4px 0 12px;
}

.src-list {
  list-style: none;
  margin: 0;
  padding: 0;
}

.src-list li {
  display: flex;
  align-items: center;
  gap: 12px;
  padding: 8px 0;
  border-bottom: 1px solid rgba(255, 255, 255, 0.03);
  font-size: var(--fs-body);
}

.tag[data-ready="true"] {
  color: var(--ok);
}

.path {
  color: var(--muted);
  font-size: var(--fs-label);
  font-family: ui-monospace, monospace;
}

.lan-urls {
  list-style: none;
  margin: 0 0 12px;
  padding: 0;
}

.lan-urls li {
  display: flex;
  align-items: center;
  gap: 8px;
  padding: 8px 0;
  border-bottom: 1px solid var(--line);
  flex-wrap: wrap;
}

.lan-urls code {
  flex: 1;
  min-width: 0;
  word-break: break-all;
  color: var(--text);
  font-family: ui-monospace, monospace;
  font-size: var(--fs-label);
}

.events {
  display: flex;
  gap: 12px;
  overflow: hidden;
  white-space: nowrap;
  color: var(--muted);
  font-size: var(--fs-label);
  border-top: 1px solid var(--line);
  padding-top: 8px;
}

.events [data-type="file.added"] {
  color: var(--ok);
}
.events [data-type="file.removed"] {
  color: var(--danger);
}

/* ---------------------------------------------------------------- 待办 */
/* 以前这里硬限 960px: 1920 的屏上整页只占左边一半, 卡片看起来"永远那么大"。
   现在跟着窗口长, 但留一个上限 —— 4K 上整页拉满 3400px, 一行文字要横穿屏幕。
   1600px 之后再宽就该分栏了, 而分栏会打断"从上往下点"的顺序。 */
.todo-pane {
  max-width: min(100%, 1600px);
}

.pane-title {
  margin: 0 0 8px;
  font-size: var(--fs-display);
  font-weight: 600;
}

.pane-sub {
  margin: 0 0 24px;
  line-height: 20px;
}

.pane-foot {
  margin: 16px 0 0;
  font-size: var(--fs-label);
  line-height: 20px;
}

.todo-list {
  list-style: none;
  margin: 0;
  padding: 0;
  border: 1px solid var(--line);
  border-radius: var(--radius-md);
  background: var(--panel);
  overflow: hidden;
}

/* 全部用 clamp(小屏值, 视口比例, 大屏值): 1280 窗口下还是原来那行, 2560 窗口下
   行高和字号一起长 —— 以前只有宽度长, 大屏上看着像一张被拉开的表。 */
.todo-row {
  position: relative;
  display: grid;
  grid-template-columns:
    clamp(36px, 2.4vw, 52px)
    minmax(0, 1fr)
    clamp(110px, 10vw, 168px)
    clamp(110px, 10vw, 168px);
  align-items: center;
  gap: clamp(12px, 1.3vw, 24px);
  padding: clamp(16px, 1.4vw, 24px) clamp(16px, 1.7vw, 32px);
  border-bottom: 1px solid var(--line);
}

.todo-row:last-child {
  border-bottom: 0;
}

/* 建议先做的那一行: 左侧一条主色, 比加粗标题更安静 */
.todo-row.next::before {
  content: "";
  position: absolute;
  inset: 0 auto 0 0;
  width: 3px;
  background: var(--accent);
}

.todo-step {
  color: var(--text-faint);
  font-size: var(--fs-label);
  letter-spacing: 1px;
}

.todo-what b {
  display: flex;
  align-items: center;
  gap: 8px;
  font-size: clamp(var(--fs-section), 0.9vw + 6px, 21px);
  font-weight: 600;
}

.todo-what small {
  display: block;
  margin-top: 4px;
  color: var(--muted);
  font-size: clamp(var(--fs-body), 0.35vw + 10px, 16px);
  line-height: 1.5;
}

.todo-tag {
  padding: 2px 8px;
  border-radius: var(--radius-pill);
  background: var(--panel-3);
  color: var(--muted);
  font-size: var(--fs-label);
  font-weight: 400;
}

.todo-tag.write {
  background: transparent;
  border: 1px solid var(--warn);
  color: var(--warn);
}

.todo-next {
  color: var(--accent);
  font-size: var(--fs-label);
  font-weight: 500;
}

.todo-num {
  color: var(--text);
  font-size: clamp(var(--fs-section), 1.1vw + 6px, 26px);
  text-align: right;
}

.todo-num small {
  display: block;
  margin-top: 4px;
  color: var(--text-faint);
  font-size: var(--fs-label);
}

/* 三态比数字小一号: 「有待办」不是一个量, 字号压到和标签同级, 免得读成"有 3 个" */
.todo-flag,
.todo-clear {
  font-size: var(--fs-label);
  letter-spacing: 0.02em;
}

.todo-flag {
  color: var(--accent);
}

.todo-clear {
  color: var(--text-faint);
}

.todo-act {
  display: flex;
  justify-content: flex-end;
}

/* ---------------------------------------------------------------- 返回 / 侧栏菜单 */
.crumb {
  margin-bottom: 12px;
  padding: 8px 12px;
  height: auto;
}

.more {
  position: relative;
  width: 100%;
}

/* 侧栏里那个「⋯ 更多」: 和主按钮同宽, 文字靠左、快捷键靠右 */
.more > button {
  display: flex;
  align-items: center;
  gap: 8px;
  width: 100%;
  padding: 8px 12px;
  text-align: left;
}

.more-menu {
  position: absolute;
  z-index: 20;
  bottom: calc(100% + 8px);
  left: 0;
  display: flex;
  flex-direction: column;
  min-width: 200px;
  padding: 8px;
  border: 1px solid var(--line-strong);
  border-radius: var(--radius-sm);
  background: var(--panel-2);
  box-shadow: 0 2px 0 rgba(255, 255, 255, 0.04) inset, 0 16px 32px rgba(0, 0, 0, 0.32);
}

.more-menu button {
  justify-content: flex-start;
  border: 0;
  background: transparent;
  text-align: left;
}

.more-menu button:hover {
  background: var(--panel-3);
}

/* 网页版「远程播放」入口: 和侧栏主按钮同宽, 在新标签页打开 /lan */
.remote-play {
  display: flex;
  align-items: center;
  justify-content: space-between;
  box-sizing: border-box;
  width: 100%;
  padding: 8px 12px;
  border: 1px solid var(--line-strong);
  border-radius: var(--radius-sm);
  background: var(--panel);
  color: var(--text);
  font-size: var(--fs-body);
  text-decoration: none;
}

.remote-play:hover,
.remote-play:focus-visible {
  border-color: var(--accent);
  color: var(--accent);
}

/* ---------------------------------------------------------------- 命令面板 */
.search-trigger {
  display: inline-flex;
  align-items: center;
  gap: 8px;
  height: 32px;
  padding: 0 12px;
  border: 1px solid var(--line);
  border-radius: var(--radius-sm);
  background: var(--panel);
  color: var(--muted);
  font-size: var(--fs-label);
}

/* 详情 tab 的标签可能很长: 截断而不是把整条 tab 条撑爆 */
.detail-tab-pair > button:first-child {
  max-width: min(200px, 26vw);
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

/* 打开过的页面 + 它的 × : 视觉上是一组, 但 × 是独立的可点区域 */
.tab-pair {
  display: inline-flex;
  align-items: center;
  border: 1px solid transparent;
  border-radius: var(--radius-sm);
}

.tab-pair:has(button.on) {
  border-color: var(--line-strong);
  background: var(--panel-2);
}

.tab-pair > button {
  border: 0;
  background: transparent;
}

.tab-pair > button.on {
  background: transparent;
}

.tab-close {
  padding: 4px 8px;
  color: var(--text-faint);
  font-size: var(--fs-label);
}

.tab-close:hover {
  color: var(--text);
}

/* tab 右键菜单: 位置跟鼠标走, 视觉沿用现有下拉菜单 */
.tab-menu {
  position: fixed;
  z-index: 70;
  display: flex;
  flex-direction: column;
  min-width: 190px;
  padding: 8px;
  border: 1px solid var(--line-strong);
  border-radius: var(--radius-sm);
  background: var(--panel-2);
  box-shadow: 0 2px 0 rgba(255, 255, 255, 0.04) inset, 0 16px 32px rgba(0, 0, 0, 0.32);
}

.tab-menu button {
  justify-content: flex-start;
  border: 0;
  background: transparent;
  text-align: left;
  white-space: nowrap;
}

.tab-menu button:hover {
  background: var(--panel-3);
}

.tab-icon {
  min-width: 44px;
  font-size: var(--fs-section);
}

.palette-veil {
  position: fixed;
  inset: 0;
  z-index: 60;
  display: flex;
  justify-content: center;
  align-items: flex-start;
  padding-top: 96px;
  background: rgba(15, 17, 21, 0.72);
}

.palette {
  width: 640px;
  max-height: 60vh;
  overflow: hidden;
  display: flex;
  flex-direction: column;
  border: 1px solid var(--line-strong);
  border-radius: var(--radius-md);
  background: var(--panel);
  box-shadow: 0 2px 0 rgba(255, 255, 255, 0.04) inset, 0 32px 64px rgba(0, 0, 0, 0.48);
}

.palette-input {
  display: flex;
  align-items: center;
  gap: 12px;
  padding: 16px 20px;
  border-bottom: 1px solid var(--line);
}

.palette-input input {
  flex: 1;
  border: 0;
  background: transparent;
  color: var(--text);
  font-size: var(--fs-section);
  outline: none;
}

.palette-list {
  list-style: none;
  margin: 0;
  padding: 8px 0;
  overflow: auto;
}

.palette-hit button {
  display: flex;
  align-items: center;
  gap: 12px;
  width: 100%;
  justify-content: flex-start;
  padding: 12px 20px;
  border: 0;
  background: transparent;
  text-align: left;
}

.palette-hit small {
  color: var(--text-faint);
  font-size: var(--fs-label);
}

.palette-hit.on button {
  background: var(--panel-2);
}

.palette-hit.off button {
  opacity: 0.5;
}

.palette-empty {
  padding: 16px 20px;
  font-size: var(--fs-body);
}

/* 面板分区标题 (条目 / 动作) 与条目命中行 */
.palette-group {
  padding: 8px 20px 4px;
  color: var(--text-faint);
  font-size: var(--fs-label);
  letter-spacing: 1px;
}

.palette-hint {
  padding: 8px 20px;
  font-size: var(--fs-label);
}

.palette-cover {
  flex: 0 0 auto;
  width: 32px;
  height: 46px;
  border: 1px solid var(--line);
  border-radius: var(--radius-xs);
  object-fit: cover;
  background: var(--panel-2);
}

.palette-cover-blank {
  display: grid;
  place-items: center;
  font-size: 14px;
  font-weight: 600;
  color: var(--text-faint);
  background: linear-gradient(160deg, var(--panel-3), var(--panel));
}

.palette-item-text {
  display: flex;
  flex-direction: column;
  gap: 2px;
  flex: 0 1 auto;
  min-width: 0;
}

.palette-item-title {
  display: flex;
  align-items: baseline;
  gap: 8px;
  min-width: 0;
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
}

.palette-item-number {
  flex: 0 0 auto;
  color: var(--muted);
  font-size: var(--fs-label);
}

.palette-item-name {
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
}

.palette-item-text small {
  color: var(--text-faint);
  font-size: var(--fs-label);
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
}

/* ---------------------------------------------------------------- 移动端窄屏
   手机视口靠 index.html 的 viewport meta 补上 (没有它手机浏览器按 ~980px 默认
   视口渲染整页再缩小, 就是主人截图里那个「桌面布局压缩到手机上」)。
   这里 ≤768px: 侧栏变左侧抽屉, 顶栏/待办行/详情字段按窄宽重排。
   桌面与网页共用这份 UI: 桌面窗口拉到 768px 以下同样得到抽屉布局, 口径一致。 */

/* 汉堡/收起按钮只在窄屏出现; 宽屏下侧栏头部包裹层不参与布局, 保持原样 */
.side-toggle,
.side-close {
  display: none;
}

.side-head-btns {
  display: flex;
  align-items: center;
  gap: 4px;
}

@media (max-width: 768px) {
  /* 顶栏只剩一行规模信息: 收紧边距, 把竖向空间让给内容 */
  .top {
    padding: 10px 12px;
    gap: 10px;
    align-items: center;
  }

  .side-toggle {
    display: grid;
    place-items: center;
    align-self: center;
    flex: none;
    width: 38px;
    height: 30px;
    padding: 0;
    border: 1px solid var(--line);
    border-radius: var(--radius-sm);
    background: transparent;
    color: var(--text);
    font-size: 15px;
    line-height: 1;
  }

  .side-close {
    display: grid;
    place-items: center;
  }

  .main {
    padding: 10px 12px;
    gap: 10px;
  }

  /* 侧栏 → 抽屉: 默认藏在画布外, .open 滑入; top 让位自绘标题栏 (36px, 与 .shell 一致) */
  .side {
    position: fixed;
    z-index: 50;
    top: 36px;
    bottom: 0;
    left: 0;
    width: min(300px, 84vw);
    background: var(--panel);
    box-shadow: 16px 0 40px rgba(0, 0, 0, 0.5);
    transform: translateX(-104%);
    transition: transform 180ms var(--ease);
  }

  .side.open {
    transform: translateX(0);
  }

  .side-scrim {
    position: fixed;
    inset: 0;
    z-index: 45;
    background: rgba(9, 11, 15, 0.55);
  }

  /* 待办行: 四列在窄屏挤不下, 改两行 —— 上: 序号+标题, 下: 数量+按钮 */
  .todo-row {
    grid-template-columns: auto minmax(0, 1fr);
    grid-template-areas:
      "step what"
      "num  act";
    row-gap: 10px;
    padding: 12px;
  }

  .todo-step { grid-area: step; }
  .todo-what { grid-area: what; }
  .todo-num { grid-area: num; text-align: left; }
  .todo-act { grid-area: act; }

  /* 详情页: 单列, 海报在上字段在下; 字段行标签单独一行, 值/锁定/来源在下 */
  .detail-body {
    grid-template-columns: minmax(0, 1fr);
    gap: 16px;
    padding: 16px 12px 40px;
  }

  .detail-banner {
    min-height: 180px;
    padding: 12px 12px 16px;
  }

  .detail-fields li {
    grid-template-columns: minmax(0, 1fr) 36px 64px;
    grid-template-areas:
      "label label label"
      "value pin   from";
    column-gap: 8px;
  }

  .detail-fields .label { grid-area: label; }
  .detail-fields .value { grid-area: value; }
  .detail-fields .pin { grid-area: pin; }
  .detail-fields .from { grid-area: from; }

  /* Ctrl K 面板: 宽屏固定 640px, 窄屏撑满留边 */
  .palette-veil {
    padding: 48px 12px 0;
  }

  .palette {
    width: 100%;
  }

  /* 弹层留白收紧 */
  .nfo-modal,
  .lightbox {
    padding: 12px;
  }

  /* 海报墙列距收紧一点: 窄屏下两列之间的缝隙不再那么宽 */
  .poster-wall {
    gap: 10px;
  }
}

</style>

