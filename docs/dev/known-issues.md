# 已知问题

> 用户报上来的**已经坏掉**的缺陷。
> 「想清楚了但决定先不做」的功能在 [roadmap.md](../roadmap.md);技术选型的取舍在 `docs/ADR/`。
>
> 每条写清楚:现象 / 来源 / **代码上能确认的事实** / 复现 / 可选做法 / 验收口径。
> 没复现过的条目不许写成「已定位」—— 事实和假设分两栏写。
>
> **已修的条目留在原地**(标 ✅ 并写明修在哪),不删:同一个现象还可能被再报一次,
> 留着能一眼看出「修过了、当时量到多少、别再犯什么」。

## 1. 上万条目的库, 翻页卡顿、偶发「假死」 — ✅ 已修 (schema v17)

**来源**:B 站 [`BV1kTyZzfEGz`](https://www.bilibili.com/video/BV1kTyZzfEGz) 评论(2026-11-26, @阿一土鳖大叔):

> 大数据量太慢, 海报墙翻页会假死, 时不时的就会假死, 我说的是上万数据的时候, 几十个我试过, 正常。

### 实测(2026-11-20, 2 万条目 / 2.02 万文件)

拆开一次 `item:list` 的五个动作,各跑 5 次取中位:

| 动作 | 修前 | 修后 |
|---|---|---|
| `listItems` 第 1 页 | 33.5 ms | 27.6 ms |
| `countItems` | 14.3 ms | 7.7 ms |
| **`countPending`** | **10,808 ms** | **16.0 ms** |
| `countExhausted` | 679 ms | 13.3 ms |
| `episodeStats` | 0.0 ms | 0.0 ms |
| **合计** | **11,535 ms** | **64.6 ms** |

**用户自己的库(3,904 条目)是 438ms**,每翻一页白等半秒 —— 还没到"假死"但已经能感觉到。

### 根因(已证实,不是推测)

`libraryClause()` 里的 correlated `exists`:

```sql
exists (select 1 from media_files m where m.number = items.number and m.library_id = ?)
```

`explain query plan` 显示优化器挑了只有 `library_id` 的索引:

```
SEARCH m EXISTS USING INDEX media_files_library (library_id=?)
```

于是 `items` 的**每一行**都要把这个库的**全部** `media_files` 扫一遍找 `number` —— O(n²)。
条目数翻倍,耗时翻四倍:2,000→102ms / 4,000→438ms / 10,000→2,613ms / 20,000→10,643ms。

### 当时的几个猜测, 量完都是错的

- ❌ **`json_each` 逐行解析 JSON 占大头** —— 实测 4.6ms。整个 `pendingWhere()` 单独跑是 5.3ms。
- ❌ **`items` 表缺索引** —— 补 `content_type` / `scrape_attempts` 后从 5.3ms 变 5.5ms,没有区别。
- ❌ **`countItems` 也慢** —— 14ms。因为它走的是 `in (子查询)` 写法(在 `itemFilters()` 里),
  同一个意思两种写法,一个 14ms 一个 10 秒。
- ❌ **`episodeStats` 是负担** —— 0.0ms。

**教训**:这份文档原先写的「哪一项占大头还没验证」是对的,先量再改。凭代码读出来的直觉在这里全错。

### 修法(schema v17)

```sql
create index media_files_library_number on media_files(library_id, number);
drop index media_files_library;   -- 复合索引的前缀, 冗余
```

```
SEARCH m EXISTS USING COVERING INDEX media_files_library_number (library_id=? AND number=?)
```

**10,685ms → 8.8ms(1200 倍)**。同时把 `libraryClause()` 从 `exists` 改成 `in` 子查询
(和 `itemFilters()` 同一个形状),这样即便索引没生效也不会退化成二次。

### 验收

- ✅ 上万条目、海报墙视图:一次 `item:list` 64.6ms(原口径要求 < 200ms)
- ✅ `packages/core/tests/query-plan.test.ts` 校验查询计划:出现全表扫就红
- ⬜ **深翻页仍是 47.5ms**(offset 近 2 万)—— `limit/offset` 的固有成本,量不大,
  真要治得改 keyset 分页,见下方"还没做的"
- ⬜ 渲染端 `goPage()` 仍无在途保护(连点"下一页"会排请求),见下方

### 还没做的 (量过, 但优先级低于上面这条)

1. **渲染端在途保护**:`goPage()`(`apps/desktop/src/App.vue`)直接改 `page` 再 `await refreshItems()`,
   连点会排一串请求。`refreshSeq` 只保证过期结果不覆盖新数据,**不会取消**已经在算的活。
   现在单次 64ms 不太能感觉到,但深翻页或大库仍会堆。**这条最便宜,值得做。**
2. **计数缓存**:按 `(libraryId, 筛选)` 缓存,写操作后失效。项目里已有先例 ——
   待办贵数字存库(`perf(todo): 贵数字存库, 点进库不再干等 20 秒`,schema v16 的 `todo_cache`)。
   现在 24ms 没必要了。
3. **keyset 分页**(`where updated_at < ?` 替代 `offset`):解决深翻页。改动面大,等真有需求。
4. **给 `items` 补索引**(`content_type` / `scrape_attempts` / `domain`):实测无收益,不做。

## 2. 点「待办」再点「条目」会「未响应」 — ✅ 已修

**来源**:用户报(2026-11-27)。原话「只要从待办, 进入条目, 就会未响应」。

### 一开始找不到

开发机上复现不出来:切 tab、翻页、切库,每个操作 1~12ms,主线程长任务 0 个。
差别在**媒体盘** —— 同步 `stat`/`readdir` 落在一块离线或慢速网络盘上,一次就是
一次系统超时,而主进程是单线程,整个 IPC 队列陪着一起等。

**所以先加度量, 再改代码**:`registerIpc` 里所有 handler 统一过一个计时包装,超过
150ms 写 `logs/slow-ipc.log`。用户复现一次, 日志第一次就指认了:

```
22505ms  todo:plans
```

### 根因

切到「待办」时, `todo_cache` 一过期就 `todoPlans(force)`, 而它要整库干跑
(`organize`) —— 每个库根先过一次同步 `statSync`(`assertLibraryMounted`)。
三块离线盘 × 每个约 7 秒系统超时 = 22505ms,全程锁死主进程。

上一轮给 `item:list` 加的可达性判断只护住了"拼封面 URL"这条路径,`todo:plans` 没护到。

### 修法

`isLibraryReachable(root, 800ms)`:异步 `stat` + `race` 封顶。`todoPlans` 先把库分两批,
读不到的直接不参与(整理计划与 nfo 比对都一样)。

**没有**把 `assertLibraryMounted` 改成异步 —— 两道门各司其职:探测走异步(要的是别卡),
真动手前仍走同步断言(那时卡住是对的,宁可拒绝也不能在半离线的盘上搬文件)。

顺带:`reachableLibraryIds` 加 in-flight 去重,`library:list` 复用它 —— 以前启动时
`libraries` / `items` / `todo` 各探一轮盘,三处各自白等 1 秒。

### 验收

- ✅ `todo:plans` 全部库(三块离线盘):22505ms → **813ms**
- ✅ 启动日志:三条 1000ms → 一条 804ms
- ✅ 用户复现:未再出现
- ⬜ 盘**在线但响应 > 800ms** 时会被判"不可达":那一轮少显示几张封面、整理计划显示 0。

### 学到什么

1. **复现不了就先加度量**。这次如果继续按"猜哪条路径"改,大概率改错地方 ——
   前一轮已经修了 `item:list`、`libraries()`,都不是它。
2. **主进程被同步阻塞时, 同期别的 handler 也会一起变慢**。看到日志里一片 channel
   同时几百毫秒,说明卡的不是它们,而是中间夹着的那次同步 IO。
3. 加包装时 `replace("ipcMain.handle(", "handle(")` 会把包装自己内部那行也换掉,
   变成自我递归、启动即爆栈。改完要**真的跑一次**,typecheck 不会报这个。

## 4. 刮削失败只显示一条原因, 未配 DMM 时把所有失败都说成「DMM 缺少凭据」 — ✅ 已修 (当前源码)

**来源**:B 站两条评论, 同一天, 两个人撞上同一句话:

- [`BV13BkSzUEBR`](https://www.bilibili.com/video/BV13BkSzUEBR) @大道-始终:
  `刮削 1 条, 失败 1 条 (DMM 缺少凭据: KURA_DMM_API_ID, KURA_DMM_AFFILIATE_ID) 怎么解决`
- [`BV1FtWo69Eih`](https://www.bilibili.com/video/BV1FtWo69Eih) @BのY:`提示dmm api id  dmm affiliate id`

### 修前代码上能确认的事实

1. **一条条目只在"所有源都没返回记录"时才判失败**(`scrape.ts` 的 `if (records.length === 0)`)。
2. 这时错误消息**只取一条**失败:先找 `code === "NEEDS_INPUT"` 的那条, 有就只显示它
   (`const blocked = failures.find(...)`), 其余源的真实失败不进消息, 只留在 `details.failures`。
3. **DMM 的 `status` 硬写成 `"ready"`**(`dmm.ts`), 没配凭据也算"可用源", 所以每次刮削
   都会真的去调它; 缺凭据是在**本地立刻抛** `NEEDS_INPUT`, 不走网络 —— 于是它永远是最先
   "有话说"的那条。
4. `source test dmm` / `dmm:test` 才用 `requirements()` 判 `missing-config`, 和刮削路径两套口径。

### 复现(2026-12-07 实测, 新建库一条 `ZZZZ-99999.mp4`)

| 场景 | 实际输出 |
|---|---|
| 直连, 刮不存在的番号 | `NEEDS_INPUT: DMM 缺少凭据: KURA_DMM_API_ID, KURA_DMM_AFFILIATE_ID` |
| `KURA_PROXY=http://127.0.0.1:1`(等于网络不通) | 同一句 |
| 直连刮真实番号 `SSIS-001` | 成功(javbus 给全字段), 但 `failures` 里照样列着 dmm 缺凭据 |

也就是说: **番号写错 / 站上没有 / 网络不通 / 事出有因的三种情况, 对用户是同一句话**。

### 修法

1. `sources/types.ts` 的 `sourceAvailability()` 统一派生实际可用性: 保留 `Source.status` 的已实现含义, 缺凭据对外显示 `missing-config`。刮削、CLI 列表/测试与 GUI 信息/DMM 测试共用。
2. 默认路由跳过缺配置来源, 报告计入 `skipped`, 不调用 `fetch`、不算请求失败。显式指定的来源缺配置时仍抛 `NEEDS_INPUT`, 列明配置名。
3. 没拿到记录时, 消息列出所有实际请求的失败原因与错误码, 也列明哪些源查无记录。仅当参与来源全部返回空时才报 `NOT_FOUND`; 混合网络错误与登录阻断时保留 `RETRYABLE`。
4. 拿到记录则仍成功, 部分来源的失败保留在报告里, 不增加 GUI 弹窗噪音。

### 验收

- ✅ 离线模拟参与来源全部查无记录: 没配 DMM 时返回 `NOT_FOUND`, 不是缺凭据
- ✅ 离线模拟连接失败/超时: 消息带各来源与错误码, 不被 DMM 遮盖
- ✅ `sourceAvailability()` 将未配置 DMM 标成 `missing-config`, CLI/GUI 复用
- ✅ 显式只用 DMM 仍提示缺少配置; 全部默认来源缺配置不谎报查无记录
- ✅ 成功时跳过 DMM 不产生失败; 任务结果与失败日志保留完整原因
- ✅ 回归测试: `packages/core/tests/scrape-errors.test.ts` (全离线, 未声称真实站点可达)

### 对外怎么说

这条已经有人被误导了。回复里要明确承认这是 Kura 的报错问题, 别让用户去折腾 DMM 凭据。

## 5. 翻译失败只报「title: The operation was aborted」, 看不出是超时还是配错 — 未修

**来源**:B 站 [`BV13BkSzUEBR`](https://www.bilibili.com/video/BV13BkSzUEBR) @抵过岁月山河(2026-12-08):
`翻译时总是提示这个title: The operation was aborted`

### 代码上能确认的事实

1. 这串报错是 fetch 被 abort 时的**原始 message**, 由 `translate.ts` 原样拼成
   `` `${field}: ${err.message}` `` 收进 `errors`。
2. 掐断它的是 `HttpClient` 的**单请求超时**: `timeoutMs ?? 15_000`, 重试 `?? 2`
   (`net/http.ts`)。15 秒是写死的, **设置里没有任何地方能改**, CLI 也没参数。
3. 翻译是**逐字段**调模型(`translate.ts`), 所以一个慢模型会把 title / plot / actors
   各拖满一次 15 秒 × 最多 3 次。
4. GUI 汇总时只取**第一条**带 error 的报告(`App.vue` 的 `firstError`), 其余字段的失败不显示。
5. 同一条链路上的 `probeTranslator`("测试 LLM")反而带 `upstreamDetail`, 比这里的报错信息多。

### 复现

填一个响应很慢或不通的模型接口(或把 baseUrl 指到本地无服务的端口), 刮削或翻译一条
带 title 的条目: 得到 `title: The operation was aborted`, 既没说超时多少秒, 也没说调的是哪个地址。

### 可选做法

1. **把 abort 翻成人话**: 捕获 `TimeoutError`/`AbortError` 时换成
   `模型 15 秒内没返回(接口 xxx, 模型 yyy)`, 并把 `upstreamDetail` 一起带上。
2. **超时可配**: 有些模型(带思考的)本来就慢, 写死 15 秒等于逼用户换模型。
   加一个 `llm.timeoutMs` 设置, 默认还是 15 秒。
3. 汇总别只报第一条: 至少附一句"N 个字段翻译失败"。

### 验收

- ⬜ 模型超时时的报错能一眼看出是超时, 且带上接口地址
- ⬜ 慢模型能把超时调大, 不用改代码
- ⬜ 多个字段失败时汇总能看到总数, 不是只有 title 一条

## 6. 界面批量刮削后没有图, 也看不出图为什么没下 — 未复现

**来源**:B 站 [`BV13BkSzUEBR`](https://www.bilibili.com/video/BV13BkSzUEBR) @SleepySeals(2026-12-12):

> json里的saveImages已经是true，但是刮削时不下载图，需要手动选中再下图。

**状态**:用户报的现象**没有复现**。下面只写代码上能确认的部分, 复现步骤待补。

### 代码上能确认的事实

1. 界面「勾选 → 刮削」走 `scrape:keys` → `scrapeKeysTask`, 里面
   `saveImages: rest.saveImages ?? rt.settings.saveImages !== false`(`scrape.ts:440`),
   也就是**默认跟随设置**, 设置的默认值是 `true`(`config.ts:55`)。
2. 真正下不下图由 `scrapeOnce` 的 `opts.saveImages !== true` 决定(`scrape.ts:265`);
   下载本身在 `saveItemImages`(`tasks/resources.ts`), 只在"字段落库之后"作为独立一步执行。
3. 失败**有**返回值: `ImageSaveResult` 带 `error`(种类是网络/403), 或者 `skipped`
   = `disabled` / `no-url`(`resources.ts`)。
4. 但这层结果**只进了 CLI 的 JSON**(`scrape` 的结果里有 `images` 字段); 界面批量刮削的
   报告只收集 `key / ok / fields / error`(`main.ts` 的 `scrape:keys` 里手拼的对象),
   **`images` 被丢掉**。所以"图没下"在界面上没有任何痕迹, 成功失败都是"刮削完成"。

### 待查(复现后再定论)

- 是**没下**(下载失败: 图床 403 / 没走代理)还是**下了但界面没显示**(`coverUrlsFor` 缓存路径)。
- CLI 实测对照(2026-12-07, 本机直连): `scrape SSIS-001` 的 `images` 是
  `{"poster":true,"thumb":true}` —— 说明这条链路本身是通的, 问题更可能出在界面路径或网络。

### 可选做法

1. 界面批量结果里带上图片结果: 至少 `图片 N 张失败`, 点开能看到 `images.error`。
2. 条目列表给"缺封面"一个可见标记 —— **已实现 `item list --missing poster` 与界面「缺封面 N」按钮**(0.6.49)。

### 验收

- ⬜ GUI 批量刮削后, 结果里能看到图片下没下、失败原因
- ⬜ 用 demo 数据复现一次, 把"下了没显示"和"根本没下"分开定性

## 7. 海报墙一片空白, 详情页却有图 — ✅ 已修 (0.6.50)

> 用户: 「为什么显示图片已缓存, 详情也有图片, 但海报墙很多图片没有显示」

截图里的数字是决定性的: **未刮削 2590 / 缺封面 2590** —— 一条都没刮, 缓存里当然
一张图都没有。墙上偶尔能看到的那些, 来自**视频旁边本来就有图**(别的工具存的
`-poster.jpg`), 走 `coverUrlsFor` 的第二级兜底。详情页有图, 也是这一级给的。

### 根因

兜底那一级是**同步** `readdirSync`, 而且一页共用一个 50ms 预算:

```ts
let sidecarBudget = 50;
const file = sidecarBudget > 0 ? firstFile.get(item.key) : undefined;   // 花完就全空
```

预算是按条目顺序花的。移动硬盘 / 网络盘上一次 `readdir` 十几毫秒, 一页 60 张的
海报墙只够前 3~5 条, 剩下的 `coverUrl` 直接给 `null` → 画首字占位。而详情页一次
只看一条, 50ms 绰绰有余。**顺序固定 → 空着的永远同一批, 刷新也一样。**

讽刺的是注释里写着「下次刷新还能补上」—— 前端拿到 `null` 就再也不请求了。

### 修法

1. `resources.ts` 新增 `findSidecarImagesAsync`(异步 `stat`/`readdir`):
   与同步版**同一套候选文件名**(抽成 `pickInDirectory`, 免得两条路径慢慢漂),
   每个目录各带超时, 同一目录的并发请求只 readdir 一次。
2. `main.ts` 的兜底改成异步 + 并发 6 + 单目录 400ms / 整页 1.5s 兜底:
   慢盘上等的是后台线程, 主线程照常响应; **不再有"预算花完就判没图"这一步**。

### 验收

- 60 条只靠旁路图(无 `resources` 行、无 `poster_urls`)的测试库:
  `items({limit:60})` 的 `coverUrl` 空值 **0 条**(旧版是 50ms 预算, 本机 SSD 上也是
  "能过", 慢盘才是重灾区); 第二次调用 16ms(目录缓存命中)。
- 海报墙 DOM: 60 张卡 / 60 个 `<img>` / 60 张 `naturalWidth > 0`。
- `622 tests pass`, typecheck 通过。

### 留下的语义差

「缺封面 N」只读 `resources` 表, **不算视频旁边现成的图** —— 所以上面那个库会显示
「缺封面 60」而墙上 60 张都有图。这是有意的(筛选不能碰文件系统, 见第 1 条),
按钮的 tooltip 里写清了。真要区分, 得把旁路也纳入判据, 那是另一次权衡。

## 8. 大库上点「待办」动不动就未响应 — ✅ 已修 (0.6.51)

> 用户: 「代办的这个统计计算太慢了（如果影片数量太多），动不动就会未响应」

实测(2 万条目、本机 SSD、页缓存热):

| 待办行 | 原来的算法 | 耗时 |
|---|---|---:|
| 未识别 / 待刮削 / 待翻译 | SQL 计数 | 20ms |
| **可整理** | **整库跑一次 `organize` 干跑** | **4,751ms** |
| NFO 待回写 | 整库跑 `syncNfo` 干跑(逐条读 .nfo 比对) | 168ms 起, 随条目数线性涨 |
| 空目录 | 遍历目录树 | 随目录数线性涨 |

未响应的直接原因不是慢, 是这些 syscall 里有**同步**的: `findSidecarImages`(`readdirSync`)、
`findResource`(`statSync`)。主进程单线程, 2 万条 × 5 次同步 syscall 在移动硬盘上就是几十秒的黑屏。

### 修法

不再数,**只要知道有没有活**(用户提的方向, 比原方案省得多):

- `hasOrganizeWork` / `hasOrganizeVideoWork`: 目标路径 vs 现有路径, 模板渲染是纯函数,
  **零磁盘 IO**, 命中第一条就返回。
- `nfoPending`: 写 nfo 时记一次基线(`todo_cache` 里的 `nfo_at:<库>` = 当时 `items.updated_at` 最大值),
  判断退化成一条 SQL。
- `hasCleanupWork`: 走目录树, 走到第一个空壳就停, 带预算(默认 1200ms); 超预算返回 `null`(界面 `…`)。
- 「空目录」单独一个通道 `todo:cleanup`(还带 30 秒缓存): 它慢, 不该把另外两行一起拖住。
- 界面: 这三行从数字变成 `有待办` / `已清空` / `…`。「算于 3 分钟前 / 重算」整段删掉 —— 不再有贵的数字。

### 验收

- ✅ 2 万条目: `todoCounts` 21ms / `todoFlags` **105ms**(原 4,751ms) / `hasCleanupWork` 单独 2.2s(不阻塞)
- ✅ GUI(40 条测试库): 整理 + 写 nfo 之前三行都是「有待办」, 之后三行「已清空」
- ✅ `629 tests pass`, typecheck 通过

### 踩到的坑

`nfoPending` 一开始写的是 `return row !== null`。**bun 的 sqlite 查不到返回 `null`,
Electron 里的 node:sqlite 返回 `undefined`** —— 桌面端因此永远显示"有待办", 而单测(bun)全绿。
`db.get()` 的契约本来写的是 `T | undefined`, 一律按真假判断, 别跟 `null` 比。

### 补: 「可整理」永远有活 (0.6.52)

用户: 「可整理为什么一直有代办, 不管清理几次」

真机库里 2602 条,**只有 4 个文件**判"要搬", 而且永远是那 4 个:

```
X:\#整理完成\RINA\BHG-007\BHG-007.mp4    → 模板算出 Rina
X:\#整理完成\Erina\EBOD-887\...          → 模板算出 ERINA
X:\#整理完成\Erina\MIAA-618\...
X:\#整理完成\HITOMI\PPPD-291\...         → 模板算出 Hitomi
```

Windows 不区分大小写, 那**是同一个目录**: 真计划里 `targetState()` 比 inode / realpath,
判"已就位"→ 不搬; 而存在性判断用的是字符串 `!==` → 永远不相等 → 那一行永远显示「有待办」,
整理多少次都不会消。

修法: `domain/materialize.ts` 加 `samePath()` / `normalizeForCompare()`(绝对路径 + 合并空白 + 小写),
番号域与影视域共用。按新判据重跑这份库: **真正不一致 0 条**。

顺带说清: 清理(cleanup)只删空壳目录, 与「可整理」无关 —— 以前那行是数字, 清了不归零会像坏了。

## 9. Windows 开启硬件转码后 QSV 被选中但极慢, HLS 兼容转码卡住/超时 — ✅ 已修 (当前源码)

**来源**: 用户报 (2026-12-23, Windows Kura v0.6.81, `lanHardwareTranscode=true`)。

**现象**: 对 1080p H.264 MP4（312MB）请求 `/hls/2504/index.m3u8` 得到 2s 分段计划，
取 `seg/0.ts` 等要 19–24 秒、并发时 503，手机切换兼容转码像卡住；正在运行的 ffmpeg 命令是
`-c:v h264_qsv -preset veryfast -global_quality 23 -look_ahead 0 ... -force_key_frames ... -f mpegts pipe:1`。
用户在同机实测 2s 1080p `testsrc2` 24fps：`h264_qsv` 2.2s，`libx264 -preset veryfast` 0.4s。

**根因 (代码确认)**: `packages/core/src/hardware-encode.ts` 旧探测只跑
`testsrc2=256x144:rate=24:duration=0.25` + `-frames:v 4`，只看退出码 0，不测耗时、不与软件基线比较；
QSV 在这台机器上能初始化并编码几帧小画面，于是被缓存选中，实际 1080p 分段每段慢 5 倍。

**修法**: 探测改为代表性 `1920x1080 / 2s / 24fps` + 实际全转码包线（profile/level/GOP/
`-force_key_frames`/AAC/TS）输出到 pipe 并校验合法 MPEG-TS；先测同机 libx264 基线，再逐个测
NVENC/QSV/AMF；单项有界超时默认 3s，候选超时按 `min(3s, max(1s, 2×软件基线))` 推导；
候选必须成功、输出合法且耗时 <= 0.8×软件基线才合格，多个合格选最快，否则缓存软件/回退 libx264。
配置关闭仍直接软件不探测；探测异步缓存/去重，不阻塞播放请求；运行期硬件失败沿用既有回退与负缓存。

**验收**: 纯逻辑（注入 run/clock）覆盖 QSV 2.2s vs 软件 0.4s 被拒并回退、最快合格选择、失败/超时/
输出异常、缓存去重、关闭配置不探测；真实 LAN 路由受控假 ffmpeg 覆盖 QSV 慢被拒后 HLS 只用 libx264、
关闭配置零探测，既有硬编成功/假阳性/网页与 HLS 回退用例保持通过；全量 `bun test`、`pnpm typecheck`、
桌面构建通过。未在真实 Windows 硬件上复测修复后的 QSV/NVENC；开发机 Linux 无真实 GPU。

## 10. 安卓拖动进度后画面直接跳到片尾停住并误记「已看」 — ✅ 已修 (当前源码)

**来源**: 主人报 (2026-12-28, Android 0.6.84+688, NAS 192.168.31.63)。多次出现, 都发生在拖动进度时;
当天装了日志版 APK 后当场复现一次 (MIGD-443)。

**现象**: 播放中快速连续拖动进度条 (本次会话 2 分钟内 64 次 seek), 某一次拖动后画面直接跳到片尾停住,
条目被记成「已看」。

**实测日志 (KuraPerf, 复现现场)**:
- 最后一次 seek 目标 7005s / 总长 10371s (67%), `SEEK_APPLY` 后 `SEEK_FIRST_FRAME` 显示播放位置**正确落在目标**;
- **50ms 后** libVLC 发出 `EndReached` —— 位置离片尾还差 56 分钟, 不可能是真播完;
- 本地缓存代理 289 次取数请求全部 206, 无失败无截断, 排除代理侧;
- App 收到 `EndReached` 按「播完」处理: `positionSec=duration` + `flushProgress(finished=true)` → 跳片尾 + 误记已看。

**根因**: libVLC (`libvlc-all:3.7.0`, `:input-fast-seek`) 内核在快速连续 seek 下的竞态, 把 seek 后
重缓冲误判为流结束。内核内部为何误报无源码级证据 (推测), 但「seek 成功落地 → 50ms 后假 EndReached」
的时序在日志里是实锤。App 侧拖动映射/钳制/合并逻辑均无缺陷。

**修法** (安卓端, `PlaybackLogic` + `PlayerController`):
1. **假结束防护**: `EndReached` 到达时若「刚下发过 seek (3s 宽限) 且位置离片尾 >10s」判定为误报 —
   不记已看、不跳片尾, 从当前位置 `beginNewPlayback` 恢复一次播放; 每次用户手势 (时间轴拖动/画面横拖)
   只允许恢复一次, 防循环。
2. **连续 seek 提交合并**: 拖动/横拖松手的提交若距上一次下发 <300ms, 并入最新目标, 窗口末只下发一次
   (`SEEK_MERGED` 日志), 降低内核被连续轰炸的概率。暂停时合并中的目标锁定暂停意图, 不自动续播。

**验收**: `PlaybackLogicTest.falseEndOnlyFiresRightAfterSeekAndFarFromEnd` 覆盖阈值/宽限期/非法输入
(24 例全过); 真机日志版验证: 30 次 <300ms 连发只下发 10 次真实 seek, 全程无假结束; 正常 seek 落点不变。
libVLC 内核误报本身无法从 App 侧根治, 防护是行为层兜底; 网页版 `<video>` 无此问题, 不涉及。
