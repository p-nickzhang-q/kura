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

## 3. 番号制库认不出的文件, 没有"手工指定番号"的入口 — 未修

**来源**:B 站 [`BV13BkSzUEBR`](https://www.bilibili.com/video/BV13BkSzUEBR) 评论(2026-12-07, @寂雪成渊):

> 大佬，欧美那些可以整理吗[吃瓜][吃瓜][吃瓜]

### 代码上能确认的事实

1. **番号制库的「未识别」页只有两个动作**:复制路径、定位(`apps/desktop/src/App.vue` 的
   `v-else-if="tab === 'unparsed'"` 分支)。没有"绑到某个番号"的按钮。
2. **`file bind` 是影视域的东西**:用法只有 `file bind <目录> --tmdb tmdb:tv:1399`
   与 `file bind <目录> --local [--title 名]`(`packages/cli/src/commands.ts`),
   两者都不接受番号。取消绑定(`file unbind`)同样只按影视条目还原。
3. 所以现在**唯一**的路子是改文件名, 让 `extractNumber`(《identify.ts》)能抽出番号, 再扫一次。
   这不是"绑定":磁盘上的名字真被改了。
4. **没有番号就判不出内容类型**。`scan` 是先 `extractNumber` 再 `detectContentType`,
   抽不出番号那一行 `number` 为空, 类型也跟着空 —— 一部没番号的欧美片会落进
   「未识别」, **而不是** `western`。
5. `detectContentType` 的固定顺序(`identify.ts`,ADR 0002)里**没有任何分支产出 `anime`**。
   `anime` 只能靠 `kura item retype <番号> anime` 手动写 —— 前提还是先有番号。

### 假设(未验证, 别当结论用)

- `western` 的路由是 `["javdb"]`(`sources/index.ts`),而 JavDB 的覆盖量**没有量过**:
  仓库里 `packages/core/tests/fixtures/javdb-*.html` 全是日系样本,`western` 没有用例,
  只有导航链接 `/tags/western?c10=1` 证明站上有这个分类。
  要给用户承诺"欧美能刮到",得先拿两个真实文件名跑出结果。

### 复现

任一 `.mp4` 命名为 `Brazzers - Some Title 2024 1080p.mp4` → 建番号制库 → `scan`
→ 待办「未识别」多一条, 列表里没有它, 界面上没有任何地方能把它指到某个番号。

### 可选做法

1. **`file bind <路径> --number ABC-123`(纯写库, 不动磁盘)**:把 `media_files.number`
   写成给定番号、按它建/复用条目。名字里没有番号的片子、以及番号被压成
   `ssis001` 这种解析器不认的写法,都能这样救。
   注意一个番号多文件是常态(分碟/多清晰度), 不能因为"已存在"就跳过或覆盖。
2. **站点键**:ADR 0002 允许无番号条目用 `site:id` 当身份。但 `site:id` 是站点给的,
   文件上没有任何线索能推出它 —— 除非让用户连站点 id 一起填。
3. **放宽 `western` 的类型判定**:不要求番号, 先按 `XXX/BRAZZERS/...` 词判成 `western`。
   代价是这类文件会带着空番号进库, 刮削没有 key 可发 —— 除非同时给它们 `local:` 身份。
   **不建议**:ADR 0002 定的"建条目时类型落定"要跟着番号走。

### 验收

- ⬜ 一个无番号文件能通过 CLI/GUI 指定番号, 重扫后进「待刮削」而不是「未识别」
- ⬜ 指定后 `organize` 能把它按维度归到 `ABC-123` 目录, 且不改磁盘上原来的文件名
- ⬜ 同一个番号再绑第二个文件时是"追加", 不是覆盖上一个
- ⬜ 绑错了能 `file unbind` 退回未识别
- ⬜ 欧美覆盖量: 用 2 个真实片名跑 `source test` / `scrape`, 把结果写进本节

### 对外怎么说

评论里**不要**说"可以绑一下" —— 现在没有这个功能。可以说的是"文件名里要有能认出来的番号,
暂时得改名重扫";欧美能不能刮到目前没有把握,别替用户打包票。

## 4. 刮削失败只显示一条原因, 未配 DMM 时把所有失败都说成「DMM 缺少凭据」 — 未修

**来源**:B 站两条评论, 同一天, 两个人撞上同一句话:

- [`BV13BkSzUEBR`](https://www.bilibili.com/video/BV13BkSzUEBR) @大道-始终:
  `刮削 1 条, 失败 1 条 (DMM 缺少凭据: KURA_DMM_API_ID, KURA_DMM_AFFILIATE_ID) 怎么解决`
- [`BV1FtWo69Eih`](https://www.bilibili.com/video/BV1FtWo69Eih) @BのY:`提示dmm api id  dmm affiliate id`

### 代码上能确认的事实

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

### 可选做法

1. **未配置就不参与**: `status` 按 `requirements()` 算, 缺凭据的源直接不进 `usable`
   (和 `source test` 同一口径)。这样"没配 DMM"根本不是失败。
2. **列出所有失败**: 抛错时带上每个源的 `site` + `code` + 原因, 别只挑一条。
   `details.failures` 已经有了, 只是没进消息。
3. 顺带: 只失败部分源、但拿到了记录时, 这些失败目前也算静默(只在 JSON 里),
   GUI 是否需要提示"3 个源里 1 个失败"另说 —— 别做成噪音。

### 验收

- ⬜ 没配 DMM 时刮一个不存在的番号, 报错说的是"来源里没有这个番号", 不是缺凭据
- ⬜ 网络不通时报错能看出来是网络问题(带上是哪个源、哪种错)
- ⬜ 没配 DMM 不影响 `source list` 把 dmm 标成 `missing-config`

### 对外怎么说

这条已经有人被误导了。回复里要明确承认这是 Kura 的报错问题, 别让用户去折腾 DMM 凭据。
