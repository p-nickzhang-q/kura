# 服务端 (`packages/server`) — P0 只读播放 + P1 任务/SSE/租约 + P2 完整管理面 + P3 Vue 双传输

> ADR 0028 的分期落地进度：**P0**（服务端骨头 + 只读浏览/播放 + token 门槛）、
> **P1**（任务型写操作 + `/api/tasks` + SSE `/api/events` + 跨进程长任务锁 schema v21）、
> **P2**（完整管理面：库管理、设置、影视域绑定、条目/待办、目录浏览、路径映射表、能力位、
> CLI 长任务锁）、**P3**（Vue 双传输 `KuraApi`：一份构建产物同时给 Electron 与服务端；
> 浏览器完整管理面走 `fetch` + SSE；服务端 `/` 托管 Vue 构建产物，内联 LAN 播放页迁到 `/lan`）。
> 为什么这样做见 [ADR 0028](../ADR/0028-服务端与网页版.md)；面向普通 NAS 用户的部署/升级步骤见
> [`deploy-nas.md`](deploy-nas.md)。

## 它是什么

- **第三个宿主**（与桌面 Electron 主进程、CLI 并列），加载同一份 `packages/core` 和同一个 `kura.db`；
  `node:sqlite` + 系统 `ffmpeg`/`ffprobe`，默认监听 `0.0.0.0:8080`。
- 传输无关的只读/播放能力在 `packages/core/src/api/`（service 层），桌面内嵌 LAN
  (`startLanServer`) 与 `packages/server` 共用同一份 HTTP 处理器 (`handleKuraRequest`)：
  路由、token 校验、Range/ETag、转码/HLS 参数、播放进度口径**只有一份实现**，桌面端行为不变。
- 任务型写操作（scan / scrape / nfo sync / translate / organize / tasks）在 `api/tasks.ts`；
  库/设置/影视域绑定/条目/待办/目录浏览在 `api/libraries.ts`、`api/settings.ts`、`api/video.ts`、
  `api/item-admin.ts`、`api/fs.ts`；桌面 IPC 与 HTTP 路由都是这些 service 的薄壳（通道名/入参/返回形状不变）。
- 事件通过宿主注入的 sink 走（桌面 `webContents.send`、服务端 SSE）；长任务互斥走
  `api/locks.ts` 的跨进程租约，**桌面 / 服务端 / CLI** 共用同一把 `long-task` 锁。
- **路径映射**：`config.json` 的 `pathMappings: [{from, to}]` + `resolveRealPath()`；DB 永远存逻辑路径。
- **网页版**：服务端在 `/` 托管 `apps/desktop/dist`（同一份 Vite 构建产物，Electron 用 `loadFile` 加载它，
  服务端用 `GET /` + `GET /assets/*` 提供它）。渲染层 `KuraApi` 运行时探测 `preload 的 kura 桥`：
  存在走 ipc（桌面行为不变），否则走 `fetch`（Bearer） + SSE；浏览器里是完整管理面。
- **LAN 播放页**：既有内联 `LAN_PLAYER_PAGE` 保留在 **`/lan?token=<token>`**（桌面内嵌 LAN 仍在 `/`，行为不变），
  manifest 的 `start_url` 在服务端随之指向 `/lan?token=...`；PWA 图标 / `sw.js` 仍公开。
- **Android App 零改动**：填 `http://<NAS>:48620` + token 即可（App 只认 baseUrl + token；`/api/*`、`/image`、
  `/video`、`/transcode`、`/hls`、`/playback` 旧路由全部不变）。

## 运行

```bash
# 本地开发 (Node 22+, 需要 node:sqlite; 仓库已装依赖后)
KURA_DATA_DIR=/tmp/kura-data KURA_PORT=8080 pnpm --filter @kura/server build
KURA_DATA_DIR=/tmp/kura-data KURA_PORT=8080 node packages/server/dist/index.js
# 或直接 bun run packages/server/src/index.ts (开发用; 生产按 ADR 用 Node)
```

环境变量：

| 变量 | 默认 | 说明 |
|---|---|---|
| `KURA_DATA_DIR` | 平台默认（Docker 里 `/data`） | 数据目录：`kura.db`、`resources/`、`config.json`、`logs/` |
| `KURA_PORT` | `8080` | 监听端口（Docker 容器内约定 8080，compose 映射宿主 `48620:8080`） |
| `KURA_HOST` | `0.0.0.0` | 监听地址 |
| `KURA_TOKEN` | — | 访问 token；**优先于** `config.json` 的 `serverToken` |
| `KURA_FFMPEG` | — | 指定 ffmpeg 绝对路径（ffprobe 同目录优先；未装时 `capabilities.transcode=false`） |
| `KURA_BROWSE_ROOTS` | 已配置库根 | 目录浏览与 `library:add` 的允许根（按平台路径分隔符 `:` / `;` 分隔）。配置了 `pathMappings` 时可填**逻辑路径**，列表时按映射换算；留空 = 用已配置的库根（逻辑路径） |
| `KURA_WEB_DIR` | 仓库 `apps/desktop/dist` / 运行目录 `web` | Vue 构建产物目录（Docker 镜像里为 `/app/web`）；托管到 `/` 与 `/assets/*` |
| `KURA_PROXY` | — | 代理地址，优先于 `config.json` 的 `proxy`（见下「服务端代理」） |

### 服务端代理（刮削 / 翻译 / TMDB）

服务端（Node）与 CLI 默认一样走 core 的 `HttpClient`，所有对外请求（刮削来源、翻译/LLM 测试、
TMDB、图片下载）都按**同一套**代理解析：

- **`KURA_PROXY` 环境变量 > `config.json` 的 `proxy`**（服务端没有桌面 Electron 的「Windows 系统代理」，
  也不读 macOS/Windows 系统代理设置）。
- **留空 = 服务端直连**（容器里没有代理软件时不要开系统级代理）。
- **填地址**：`192.168.1.20:7890` 或 `http://192.168.1.20:7890`（没写 scheme 自动补 `http://`；
  `socks://` 统一成 `socks5://`）。Clash 跑在另一台电脑时填那台电脑的局域网 IP + 它的 HTTP 端口，
  并在 Clash 打开「允许局域网连接 / Allow LAN」、放行防火墙端口。Docker 容器里的 `127.0.0.1`
  指容器自己，指向宿主机/NAS 上的代理请用局域网 IP（或 compose 的 host 网关）。
- **`auto`**：启动/首次请求时探测常见本地代理端口（7890 / 7891 / 7897 / 1080 / 10808 / 20171；
  Linux 下也探测 WSL 网关）。Bun/CLI 用真实 204 请求验证代理转发；Node/服务端退化为对候选地址做
  TCP connect 探活（端口有人听即认为可用），都不通时回退直连。容器里通常没有本地代理，
  填 `auto` 往往探不到，建议直接填明确地址。
- 设置页「测试代理」/ `POST /api/proxy/test` 报出配置值、实际在用值与可达性；`POST /api/llm/test`、
  `POST /api/dmm/test`、`POST /api/tmdb/test` 与刮削/翻译任务共用同一份 `httpFor` 解析结果。
- 代理地址与 `KURA_PROXY` 都不进日志；只有请求失败时的错误提示可能包含代理地址（不含凭据）。

### 访问 token（等同密码）

- 来源优先级：**`KURA_TOKEN` 环境变量 > `config.json` 的 `serverToken` > 首次启动生成并写入
  `config.json`（0600）**。与桌面内嵌 LAN 的 `lanToken` 不通用，但同一套算法/常时间校验
  （`isValidLanToken`）。
- 请求方式：`?token=<token>`（浏览器 / Android / 播放器）或 `Authorization: Bearer <token>`
  （脚本/agent；服务端额外支持，桌面内嵌 LAN 仍只认 query）。
- **无 token / 错 token 一律 404**（先鉴权再路由，不泄露路由与资源是否存在）；
  公开的只有给浏览器加载外壳用的静态资产（Vue 构建产物 `/`、`/index.html`、`/assets/*`）与既有 PWA 资产
  （`/icons/*` 白名单、`/apple-touch-icon.png`、`/sw.js`，按 `findLanPublicAsset` 在鉴权前分流）。
- **不打印 token**：启动日志只说 token 来源，不打印明文或带 token 的 URL；`/healthz` 不含 token；
  `/data/config.json` 是用户自己查看 token 的唯一地方（`docker exec kura-server cat /data/config.json`）。
- 轮换：改 `KURA_TOKEN` 或改 `config.json` 的 `serverToken` 后重启即可，旧链接/Android 配置立即失效。
- **浏览器网页版 token 处理**：
  - 打开 `http://<NAS>:48620/?token=<访问 token>`：页面把 token 存进 **localStorage**（键 `kura.token`，
    关掉浏览器重开仍有效；旧版本 sessionStorage 里的 token 会在首次读取时自动提升迁移并清掉旧值），
    并立刻用 `history.replaceState` 把 query 里的 token 从地址栏抹掉；
  - 安全提示：token 等同密码，持久化在该浏览器的 profile 里。共用电脑、换设备或怀疑泄露时，清除该站点的
    浏览器数据，或改 `config.json` 的 `serverToken` / `KURA_TOKEN` 后重启轮换；
  - 之后的 API 用 `Authorization: Bearer <token>`（服务端已支持），图片 URL（`imageUrl()`）与 SSE `/api/events`
    只能走查询参数 `?token=` 时由客户端自动拼接；全程日志/错误信息不打印 token；
  - 无 token / 无效 token：`/` 仍是公开的 Vue 应用外壳，页面会向 `/api/capabilities` 探测并显示
    「缺少访问 token / 访问 token 无效」提示页（可粘贴 token 重试）；**所有数据路由仍 404**（`/api/*`、`/lan`、`/manifest.webmanifest`）。
- **公网明确不做**：仅局域网（含 Docker 网桥）；远程请套 VPN 或你自己的反代 + HTTPS。
  反代请配置 access log 不记 query（token 在 URL 里），页面响应已带 `Referrer-Policy: no-referrer`。

## 路由（P0 只读播放）

沿用现有 LAN 路径（`?token=` 或 Bearer 鉴权；未知/无 token 一律 404）：

| 方法 | 路径 | 说明 |
|---|---|---|
| GET/HEAD | `/`、`/index.html` | **Vue 构建产物入口**（公开的应用外壳，不含库数据；页面脚本读取/提示 token） |
| GET/HEAD | `/assets/*` | **Vue 构建产物静态资源**（公开，只按精确路径读取；长缓存 immutable；拒绝 `..`/穿越） |
| GET/HEAD | `/lan`、`/lan/` | 内联 LAN 播放页（需 token；manifest 链接含当前 token）；桌面内嵌 LAN 仍在 `/` |
| GET | `/manifest.webmanifest` | PWA manifest（`start_url=/lan?token=...`；需鉴权） |
| GET/HEAD | `/icons/icon-192.png`、`/icons/icon-512.png`、`/icons/icon-maskable-512.png`、`/apple-touch-icon.png`、`/sw.js` | 公开静态资产（不鉴权，仅固定路径） |
| GET/HEAD | `/api/items` | 条目列表（筛选/分页/封面/播放聚合；支持 `libraryId` 按库过滤、`sort=<字段>[:desc]` 排序（字段同 `itemOrderBy` 白名单）；与桌面 LAN 同形 JSON） |
| GET/HEAD | `/api/libraries` | LAN 选库用最小库列表（`id`/`name`/`domain`/`sortOrder?`，不含 `root`；服务端管理面同路径优先返回更完整库数组） |
| GET/HEAD | `/api/item?key=` | 条目详情 + 文件列表 + 探测编码 + 进度 |
| GET/HEAD | `/api/facets` | 筛选候选值（limit 1..200，默认 200，与桌面管理端一致） |
| GET/HEAD | `/api/capabilities` | 宿主能力；见下「能力位」 |
| GET/HEAD | `/image?key=&kind=cover\|panorama`（别名 `/api/image`） | 封面/展开图（ETag/304/Last-Modified；服务端额外提供 `/api/image` 别名） |
| GET/HEAD | `/video/:fileId` | 已登记视频文件流（Range/If-Range/ETag/If-None-Match/304/416 与桌面完全一致） |
| GET/HEAD | `/transcode/:fileId` | 按需转码 H.264/AAC fMP4 流（`mode=copy` 为原文件重封装） |
| GET/HEAD | `/hls/:fileId/index.m3u8`、`/hls/:fileId/seg/:index.ts` | HLS 按需转码（ADR 0016） |
| POST | `/playback` | 写播放进度（唯一写入口，只写 `playback_progress`；GET/HEAD 405） |
| GET/HEAD | `/api/resource?name=<sha1>.<ext>` | 图片缓存资源（仅服务端；白名单 `^[a-f0-9]{8,64}\.(jpg\|jpeg\|png\|webp\|gif)$`，限定在 `dataDir/resources` 内） |
| GET/HEAD | `/healthz` | **不鉴权**，只回 `{ok, version, schemaVersion}`，不含库内容/密钥/token |

### 静态资源放行规则（P3）

公开（**不鉴权**）的只有「应用外壳」与既有 PWA 资产，浏览器拿不到任何库数据：
- `GET /`、`GET /index.html` → `<webDir>/index.html`（`Cache-Control: no-store`，`Referrer-Policy: no-referrer`）；
- `GET /assets/*` → `<webDir>/assets/` 下的精确文件（`Cache-Control: public, max-age=31536000, immutable`；
  解码后拒绝空段、`.`、`..`、反斜杠、绝对路径，只允许 assets 目录内文件，不列目录不读 `webDir` 其它文件）；
- 既有 `findLanPublicAsset` 白名单：`/icons/icon-192.png`、`/icons/icon-512.png`、`/icons/icon-maskable-512.png`、
  `/apple-touch-icon.png`、`/sw.js`（固定精确路径，其它 `/icons/*` 仍 404）；
- `GET /healthz` 不鉴权，只回 `{ok, version, schemaVersion}`。

其余全部先鉴权再路由：`/api/*`（含只读列表/图片/能力位）、`/lan`、`/manifest.webmanifest`、`/image`、
`/video/:id`、`/transcode/:id`、`/hls/...`、`/playback` —— 无/错 token 一律 **404**（不泄露路由存在性）。
`/assets/*` 与 `/` 公开是 P3 的设计取舍：这样浏览器刷新/无 token 时仍能加载 Vue 外壳并显示明确提示；
JS/CSS 是公开代码，不含 DB/token/密钥。Vue 构建用相对 `base: "./"`，同一份 `dist/index.html` 在 Electron
`loadFile` 与服务端 HTTP 根下都能加载资源。

### 浏览器里的网页版（P3）

- 入口 `http://<NAS>:48620/?token=<访问 token>`（或已在 localStorage 里有 token 时直接打开 `/`）。
- 完整管理面可用：条目列表/筛选/详情/收藏/锁定/改类型、扫描（含进度）、刮削、翻译（含进度）、NFO 同步/恢复、
  整理 preview → 确认 apply、库管理（增/删/改名/排序/换库根/模板/整理开关/清空目录/修路径）、设置、
  待办、影视域绑定/找建议/改绑/合并/解绑、任务列表/取消/重跑/失败项、目录浏览 `/api/fs/list`、图片/播放。
- **浏览器不能用的桌面专属交互**（按 `capabilities` / 传输自动隐藏或禁用，接口存在但服务端回 501）：
  - 打开文件/定位（`data:open`、`files:reveal` → `revealInFolder:false`，页面隐藏「定位/打开」按钮）；
  - 系统目录选择框：建库与 `relocate` 改用 `/api/fs/list` 的路径浏览弹窗 + 手填路径，路径放进请求体；
  - 窗口控制按钮（最小化/最大化/关闭/DevTools）与自绘标题栏拖拽（`window:*` 为 no-op，页面隐藏按钮）；
  - 手机 LAN 播放开关（桌面内嵌 LAN 专属；服务端本身就是常驻 HTTP 服务，页面隐藏该设置项）；
  - 自动更新提示（`checkUpdate` 路由仍在，页面在浏览器模式隐藏桌面更新提示/按钮）。
- 写操作确认：`organize apply`、`library remove`、`library cleanup`、`library repair-paths`、`library relocate`、
  `nfo recover` 都遵守「先 preview/干跑 → 浏览器确认对话框 → 第二次请求带 `confirm:true`」；
  `organize apply` 页面本身也有二次确认态。
- 只读卷：`/api/capabilities` 报 `organizeAvailable:false` + 原因，整理预览仍可用、确认应用被禁用。
- 目录浏览只允许 `KURA_BROWSE_ROOTS`（默认已配置库根）之内；**全新库第一次建库**时若没有库根，
  先配 `KURA_BROWSE_ROOTS`（或直接在弹窗输入路径），之后再浏览。

### 能力位（`GET /api/capabilities`）

- 桌面内嵌 LAN：保持原样只回 `{ffmpeg, ffprobe, transcode}`（已有客户端依赖）。
- 服务端额外报：
  - `revealInFolder: false`（没有 Electron `shell`；`data:open`/`files:reveal` 的 HTTP 等价路由回 501）；
  - `organizeAvailable: boolean` + `organizeReason: string | null`：探测媒体库根是否可写
    （`stat` 模式写位 + `access(W_OK)`，经 `pathMappings` 换算后探测）。没有库、所有库都设为
    「只索引 (`organizeEnabled:false`)」、卷只读 (`:ro`) 或库根未挂载时明确置 `false` 并给出原因，
    而不是等点了整理才失败。只读卷 + `organizeEnabled:false` 是合法组合：扫描/刮削/播放/只读访问照常可用；
  - `transcode` 仍按系统 ffmpeg/ffprobe 探测；没装时 `transcode:false`，直连不受影响。

## 路由（P1 任务型写操作 + SSE）

全部是**服务端专属**（桌面内嵌 LAN 不新增这些路由，只读 + `POST /playback` 不变）。
同样先鉴权再路由：无/错 token 一律 **404**（不泄露路由存在）。只接受 POST 的端点对
`GET/HEAD` 回 **405 + `Allow: POST`**；`/api/tasks` 系列对 `POST` 回 405。任何 GET 都不改库。

### 任务

| 方法 | 路径 | 说明 |
|---|---|---|
| GET | `/api/tasks?limit=20` | 任务列表（最近 `limit` 条，1..200，默认 20）→ `{ tasks: TaskRow[] }` |
| GET | `/api/tasks/:id?failureLimit=200` | 任务详情 + 失败项 → `{ task, failures }`（失败项来自任务 jsonl 日志，`limit` 1..1000） |
| GET | `/api/tasks/:id/failures?limit=200` | 只取失败项（= IPC `tasks:failures`）→ `TaskFailure[]` |
| POST | `/api/tasks/:id/cancel` | 停止任务（= IPC `tasks:stop`）→ `{ stopped, reason }`；`queued` 直接改状态，`running` 只能中断**本进程**发起的那一个（别的宿主发起的回 400 并说明） |
| POST | `/api/tasks/:id/retry` | 重跑历史任务（= IPC `tasks:retry`，body `{ onlyFailed?: boolean }`）→ `{ taskId, type, count }`。`onlyFailed` 读原任务 jsonl 里的失败番号只重跑那些；支持 `scrape.pending` / `scrape.keys` / `translate.pending` / `translate.items` / `nfo.sync`，其它类型回 400 |

### 任务写入口

返回形状与桌面同名 IPC handler 一致（同一份 service 函数）：

| 方法 | 路径 | body | 对应 IPC / service |
|---|---|---|---|
| POST | `/api/scan` | `{ libraryId, force? }` | `scan:start` / `scanStartApi` → `ScanReport`（长任务锁「扫描」） |
| POST | `/api/scrape` | `{ limit? }` | `scrape:pending` / `scrapePendingApi` → `ScrapePendingResult`（写一条 `scrape.pending` 任务行） |
| POST | `/api/scrape/keys` | `{ keys: string[] }` | `scrape:keys` / `scrapeKeysApi`（影视走 TMDB，番号走来源路由；长任务锁「刮削」） |
| POST | `/api/scrape/show` | `{ key }` | `scrape:show` / `scrapeShowApi`（未配 TMDB 回 400 `NEEDS_INPUT`） |
| POST | `/api/scrape/cancel` | — | `scrape:cancel` → `{ cancelled }` |
| POST | `/api/nfo-sync` | `{ libraryId?, number?, numbers?, apply?, includeUnscraped?, writeOnly? }` | `nfo:sync` / `nfoSyncApi`（`apply` 不为 true 时干跑、不建任务行） |
| POST | `/api/translate` | `{ limit? }` | `translate:pending` / `translatePendingApi`（未配置 LLM/未开翻译回 400 `NEEDS_INPUT`） |
| POST | `/api/translate/items` | `{ keys: string[] }` | `translate:items` / `translateItemsApi`（长任务锁「翻译」） |
| POST | `/api/translate/cancel` | — | `translate:cancel` → `{ cancelled }` |
| POST | `/api/organize/preview` | `{ libraryId }` | `organize:preview` / `organizePreviewApi`（只算计划，不改任何东西，不占锁） |
| POST | `/api/organize/apply` | `{ libraryId, confirm: true }` | `organize:apply` / `organizeApplyApi` → `{ ...report, taskId }` |
| POST | `/api/resource/fetch` | `{ key }` | `resource:fetch` / `resourceFetchApi`（长任务锁「下载海报」） |

**`organize/apply` 必须显式 `confirm: true`**（HTTP 不弹窗；对应桌面那个确认弹窗，ADR 0002 决策 5）。
缺 `confirm`、`confirm:false` 或 `confirm:"true"`（字符串）一律 **400**，不建任务行、不动磁盘。
`preview` 与 `apply` 的计划出自同一份 `organize` / `organizeVideo`（同一个 `Plan`），不是两套算法。

### SSE：`GET /api/events`

- **一个流**，`text/event-stream`；每条业务事件是 `data: {"channel":"<通道>","payload":<原 payload>}\n\n`。
- `channel` 沿用桌面现有的 **7 个业务推送通道**：`scan:event`、`scrape:progress`、
  `translate:progress`、`nfo:progress`、`organize:progress`、`suggest:progress`、`bind:progress`。
  `window:state` 是窗口状态、桌面专属，**不进 SSE**。
- 鉴权：**EventSource 只能把 token 放 query**（`?token=`），所以这条路由按 query token 校验；
  脚本也可以用 `Authorization: Bearer`。无/错 token 仍是 404。
- 心跳：每 15s 一行注释 `: keepalive`（连上时先发 `: connected`）。
  响应头带 `X-Accel-Buffering: no`（避免反代缓冲整条流）、`Cache-Control: no-store`、
  `Referrer-Policy: no-referrer`。
- 断连清理：客户端断开（socket close）时从订阅表里摘掉并清掉心跳定时器；服务关停时结束所有 SSE 连接。
- **SSE 不靠内存补状态**：进度事件不落库；任务状态的真源是 `tasks` 表，重连后客户端调
  `GET /api/tasks`（和 `GET /api/tasks/:id`）取快照即可补齐。
- 事件 payload 里不含 token；服务端也不打印请求日志（URL 里带 token）。

## 路由（P2 完整管理面）

全部服务端专属，先鉴权再路由（无/错 token 一律 404）；复杂筛选的只读查询用 POST（读操作，
绝不改库）。**危险操作统一两步**：先 dry-run/preview（不带 `confirm`），真正执行必须
`confirm:true`；缺 confirm / `confirm:false` / 字符串 `"true"` 一律 **400** 且不改库/磁盘：

- `POST /api/library/remove`（可先 `POST /api/library/remove/preview`）
- `POST /api/library/relocate`（不带 `apply:true` 为干跑；`apply:true` 需 `confirm:true`）
- `POST /api/library/repair-paths`（`apply:true` 需 `confirm:true`）
- `POST /api/library/cleanup`（`apply:true` 需 `confirm:true`）
- `POST /api/nfo/recover`（不带 `apply:true` 为干跑；`apply:true` 需 `confirm:true`）
- `POST /api/organize/apply`（需 `confirm:true`）

### 库管理

| 方法 | 路径 | body / query | 对应 IPC / service |
|---|---|---|---|
| GET | `/api/libraries` | — | `library:list` / `libraryListApi`（含 `rootMissing`，经路径映射探测） |
| POST | `/api/library/add` | `{ root, name?, domain?: "av"\|"video", template?, organizeEnabled? }` | `library:add` / `libraryAddApi`（HTTP 用请求体路径，不弹 dialog；配置了 `KURA_BROWSE_ROOTS` 或在已有库根时要求白名单内） |
| POST | `/api/library/rename` | `{ libraryId, name }` | `library:rename` / `libraryRenameApi` |
| POST | `/api/library/remove/preview` | `{ libraryId }` | `libraryRemovePreviewApi` → `{ library, removedFiles, removedItems }` |
| POST | `/api/library/remove` | `{ libraryId, confirm: true }` | `library:remove` / `libraryRemoveApi`（只删索引，不动磁盘） |
| POST | `/api/library/relocate` | `{ libraryId, root, apply?, confirm? }` | `library:relocate` / `libraryRelocateApi` |
| POST | `/api/library/set-template` | `{ libraryId, dimension? \| template? }` | `library:set-template` / `librarySetTemplateApi` |
| POST | `/api/library/set-organize` | `{ libraryId, enabled }` | `library:set-organize` / `librarySetOrganizeApi` |
| POST | `/api/library/reorder` | `{ ids: number[] }` | `library:reorder` / `libraryReorderApi` |
| POST | `/api/library/repair-paths` | `{ libraryId?, apply?, confirm? }` | `library:repair-paths` / `libraryRepairPathsApi` |
| POST | `/api/library/cleanup` | `{ libraryId?, apply?, confirm? }` | `library:cleanup` / `libraryCleanupApi`（长任务锁「清理空目录」） |

### 设置 / 元信息 / 网络自检

| 方法 | 路径 | body / query | 对应 IPC / service |
|---|---|---|---|
| GET | `/api/config` | — | `config:get` / `configGetApi`（`maskSettings` 脱敏回显，含 `pathMappings`；不回显密钥） |
| POST/PUT | `/api/config` | `{ apiId?, affiliateId?, proxy?, llmBaseUrl?, llmApiKey?, llmModel?, translate?, saveImages?, suggestAliases?, scrapeConcurrency?, crackedKeywords?, javdbCookie?, tmdbApiKey?, pathMappings? }` | `config:set` / `configSetApi`（写 `config.json` 0600；收到脱敏值视为没改，绝不覆盖真密钥；只回脱敏值） |
| POST | `/api/llm/test` | — | `llm:test` / `llmTestApi`（未配置回 400 `NEEDS_INPUT`） |
| POST | `/api/dmm/test` | `{ probe? }` | `dmm:test` / `dmmTestApi` |
| POST | `/api/tmdb/test` | `{ probeId? }` | `tmdb:test` / `tmdbTestApi`（未配 key 回 200 `{ok:false,status:"missing-key"}`） |
| POST | `/api/tmdb/search` | `{ kind: "tv"\|"movie", query }` | `tmdb:search` / `tmdbSearchApi`（未配 key 回 400 `NEEDS_INPUT`） |
| POST | `/api/tmdb/suggest` | `{ libraryId?, kind?, dirs?, ai? }` | `tmdb:suggest` / `tmdbSuggestApi`（长任务锁「找绑定建议」+ `suggest:progress`） |
| POST | `/api/proxy/test` | — | `proxy:test` / `proxyTestApi` |
| GET | `/api/app-info` | — | `app:info` / `appInfoApi`（版本、schema、计数、来源可用性） |
| GET | `/api/update-check` | — | `update:check` / `updateCheckApi`（只提示，不自动更新） |

### 影视域绑定 / 刮削

| 方法 | 路径 | body | 对应 IPC / service |
|---|---|---|---|
| POST | `/api/file/dirs` | `{ libraryId?, limit?, offset?, kind? }` | `file:dirs` / `fileDirsApi` |
| POST | `/api/file/unrecognized` | `{ libraryId?, limit? }` | `file:unrecognized` / `fileUnrecognizedApi` |
| POST | `/api/file/bind` | `{ libraryId, dir, key, paths?, season?, dryRun? }` | `file:bind` / `fileBindApi`（绑完立刻刮一次；未配 TMDB 只绑不刮） |
| POST | `/api/file/bind-local` | `{ libraryId, dir, paths?, title?, type?, dryRun? }` | `file:bind-local` / `fileBindLocalApi` |
| POST | `/api/file/bind-many` | `{ libraryId, items: [{dir,key,paths?}] }` | `file:bind-many` / `fileBindManyApi`（长任务锁「绑定并刮削」+ `bind:progress`） |
| POST | `/api/file/set-season` | `{ libraryId, dir, season, key? }` | `file:set-season` / `fileSetSeasonApi` |
| POST | `/api/item/dirs` | `{ key }` | `item:dirs` / `itemDirsApi` |
| POST | `/api/item/episodes` | `{ key }` | `item:episodes` / `itemEpisodesApi` |
| POST | `/api/item/spread-seasons` | `{ key, dir? }` | `item:spread-seasons` / `itemSpreadSeasonsApi` |
| POST | `/api/item/rebind` | `{ key, newKey }` | `item:rebind` / `itemRebindApi` |
| POST | `/api/item/unbind` | `{ key }` | `item:unbind` / `itemUnbindApi` |
| POST | `/api/item/merge` | `{ from, into }` | `item:merge` / `itemMergeApi`（只做电影） |

### 条目 / 待办 / NFO 恢复

| 方法 | 路径 | body | 对应 IPC / service |
|---|---|---|---|
| POST | `/api/items/query` | `ItemListInput`（筛选/分页/排序） | `item:list` / `itemListApi`（桌面同形，含 `coverUrl`；HTTP 默认 `/api/image?...`） |
| POST | `/api/items/keys` | `ItemListInput` | `item:keys` / `itemKeysApi` |
| POST | `/api/items/get` | `{ key }` | `item:get` / `itemGetApi`（桌面详情形状） |
| POST | `/api/items/facets` | `{ libraryId? }` | `item:facets` / `itemFacetsApi` |
| POST | `/api/item/files` | `{ key }` | `item:files` / `itemFilesApi` |
| POST | `/api/files/unparsed` | `{ libraryId?, limit?, offset? }` | `files:unparsed` / `filesUnparsedApi` |
| POST | `/api/item/update` | `{ key, patch?, pin?, unpin? }` | `item:update` / `itemUpdateApi` |
| POST | `/api/item/favorite` | `{ key, favorite }` | `item:favorite` / `itemFavoriteApi` |
| POST | `/api/item/retype` | `{ key, contentType }` | `item:retype` / `itemRetypeApi` |
| POST | `/api/item/retype-detect` | `{ apply? }` | `item:retype-detect` / `itemRetypeDetectApi` |
| POST | `/api/todo/counts` | `{ libraryId? }` | `todo:counts` / `todoCountsApi` |
| POST | `/api/todo/flags` | `{ libraryId? }` | `todo:flags` / `todoFlagsApi` |
| POST | `/api/todo/cleanup` | `{ libraryId? }` | `todo:cleanup` / `todoCleanupApi` |
| POST | `/api/todo/recover` | `{ libraryId? }` | `todo:recover` / `todoRecoverApi` |
| POST | `/api/nfo/recover` | `{ libraryId, apply?, confirm? }` | `nfo:recover` / `nfoRecoverApi` |

### 目录浏览与桌面专属

| 方法 | 路径 | 说明 |
|---|---|---|
| GET | `/api/fs/list?path=` | 服务端目录浏览。只允许 `KURA_BROWSE_ROOTS`（未设时 = 已配置库根）之内；省略 `path` = 第一个根；`..` 归一后越界、映射后越界、符号链接逃逸都回 400，不存在回 404；不列白名单外目录。返回 `{ path, roots, dirs:[{name,path,isDirectory,size}], files:[...] }`（逻辑路径） |
| POST | `/api/data/open` | 桌面 `shell.openPath` 专属：服务端回 **501** `{code:"DESKTOP_ONLY"}` |
| POST | `/api/files/reveal` | 桌面 `shell.showItemInFolder` 专属：服务端回 **501** `{code:"DESKTOP_ONLY"}` |

### 错误码映射

所有错误体是 `{ error, code, exitCode, details? }`（`code` 是 `EXIT` 的名字，`exitCode` 是数值）：

| `AppError` 退出码 | HTTP | 典型场景 |
|---|---|---|
| `USAGE` (2) | 400 | 参数非法、`confirm` 缺失、越界路径、任务已结束还取消/重跑、任务类型不支持重跑 |
| `NEEDS_INPUT` (4) | 400 | 未配置 LLM / 未开启翻译 / 未配置 TMDB key / 未配置来源凭据 |
| `RETRYABLE` (3) | **409** | 另一个宿主（桌面版 / CLI / 另一个请求）正持有长任务锁、下载图片失败 |
| `NOT_FOUND` (5) | 404 | 库 / 任务 / 条目 / 目录不存在 |
| `INTERNAL` (10) | 500 | bug |
| 桌面专属能力 | 501 | `/api/data/open`、`/api/files/reveal`（另见 `/api/capabilities` 的 `revealInFolder:false`） |

## 跨进程长任务锁（schema v21）

桌面版、服务端与 CLI 可以同时开同一个 `kura.db`，而 `organize` 是唯一不可逆的动作。
互斥靠 `locks(name pk, owner_pid, host, acquired_at, heartbeat_at)` 一张租约表（只在迁移里追加，v20→v21 幂等）：

- **一把全局锁**：`name = 'long-task'`，`scan` / `organize` / `nfo sync` / `translate` / `scrape` / `cleanup`
  共用（与桌面原来那个进程内的 `exclusive()` 同语义，现在收进 `packages/core/src/api/locks.ts`）。
- 抢不到立刻失败：`AppError(..., EXIT.RETRYABLE)`（退出码 3，HTTP 409）—— 不排队、不阻塞；
  进程内第二个长任务沿用桌面原本文案 `已有任务在进行: <标签>` 与 `{ busy }`。
- **心跳/过期**：持有者每 15s 写一次 `heartbeat_at`，超过 60s 没心跳可被别的进程接管；
  同一台机器上 `owner_pid` 已经不在了也立刻算过期（崩了重启不用等 60 秒）。
- 与 `tasks.owner_pid` / `recoverInterrupted` 协调：`openRuntime()` 迁移后先
  `recoverInterrupted()`（把死进程的 `running` 任务行改成 `interrupted`），再
  `releaseStaleLocks()` 清掉过期/死进程的租约。
- 停止按钮：`cancelActiveLongTask` 中断本进程那个 `AbortController`；跨进程的任务停不了，
  取消/停止接口会明说（400 `USAGE`）而不是假装成功。
- **CLI**：`scan` / `scrape` / `nfo sync --apply`（以及 `nfo recover --apply`）/ `translate` /
  `organize --apply` / `cleanup --apply` 同一把锁；抢不到按退出码 `3` (`RETRYABLE`) 失败并给出可读信息；
  干跑预览（`organize` 不带 `--apply`、`nfo sync` 不带 `--apply`）不占锁。

## 路径映射（`pathMappings`，ADR 0028 决策 5）

库里 (`libraries.root` / `media_files.path`) 永远存**逻辑路径**（NAS 上看到的绝对路径）；容器/服务端里
实际可读的路径由 `config.json` 的 `pathMappings` 前缀换算，**不改 DB 里的绝对路径**。

`config.json` 示例（0600）：

```json
{
  "pathMappings": [
    { "from": "/volume1/video", "to": "/media/video" },
    { "from": "/volume1/video/anime", "to": "/media/anime" }
  ]
}
```

- 规则：**最长前缀优先**；只在路径分隔符边界匹配（`/volume1/video` 不匹配 `/volume1/video2`）；
  只换前缀，不动其余部分；没命中映射原样使用。同路径挂载（`-v /volume1/video:/volume1/video`）
  不需要任何配置（`pathMappings: []`）。
- `resolveRealPath(rt, logicalPath)` 是唯一换算入口；读盘/写盘/遍历前都过它：
  `resolveRegisteredVideoPath`、`resolveItemImagePath`、扫描遍历、`assertLibraryMounted`、
  NFO 写回（番号制与影视域）、`organize` 计划/apply、`repair-paths`、`cleanup`、封面/资源读取、
  `/api/fs/list`、`placeImagesBesideVideo` 等。映射后仍要过库根/越界校验。
- 建库：服务端 `POST /api/library/add` 的 `root` 写**逻辑路径**（用户输入/浏览到的路径）；
  映射后真实目录不存在时 `scan` 报可读错误（区分媒体卷没挂 / 映射没配 / 权限/只读）。
- **不在容器里跑 `kura library relocate` 改库**（会把容器路径写进 DB，回桌面全错）；`relocate` 留给真正的换盘/换根。
- 群晖 / FnOS 提示：SMB/NFS 上 `fs.watch` 不可靠（本来也不做 watch）；从 Windows 桌面库搬 NAS 不要直接拷
  `kura.db`（`media_files.path` 是 `D:\...`）：在服务端 `library add` 新库 + `scan` + `nfo sync`（盘上有 nfo 和
  `poster.jpg` 能捞回来），或用 `library repair-paths`/`relocate` 改前缀。

## 73 个桌面 IPC 通道覆盖表

service 函数在 `packages/core/src/api/`，桌面 IPC handler 与服务端 HTTP 路由都是薄壳；
桌面通道名/入参/返回形状/推送事件不变（`tests/ipc-channels.test.ts` 守）。

| # | IPC 通道 | service | HTTP 路由 | 备注 |
|---|---|---|---|---|
| 1 | `app:info` | `appInfoApi` | `GET /api/app-info` | 版本/schema/计数/来源可用性 |
| 2 | `config:get` | `configGetApi` | `GET /api/config` | 脱敏 |
| 3 | `config:set` | `configSetApi` | `POST/PUT /api/config` | 0600；脱敏值不覆盖真密钥 |
| 4 | `data:open` | — | `POST /api/data/open` → 501 | 桌面专属（Electron `shell.openPath`）；能力位 `revealInFolder:false` |
| 5 | `dmm:test` | `dmmTestApi` | `POST /api/dmm/test` | |
| 6 | `file:bind` | `fileBindApi` | `POST /api/file/bind` | |
| 7 | `file:bind-local` | `fileBindLocalApi` | `POST /api/file/bind-local` | |
| 8 | `file:bind-many` | `fileBindManyApi` | `POST /api/file/bind-many` | 锁 + `bind:progress` |
| 9 | `file:dirs` | `fileDirsApi` | `POST /api/file/dirs` | |
| 10 | `file:set-season` | `fileSetSeasonApi` | `POST /api/file/set-season` | |
| 11 | `files:reveal` | — | `POST /api/files/reveal` → 501 | 桌面专属（Electron `shell.showItemInFolder`） |
| 12 | `files:unparsed` | `filesUnparsedApi` | `POST /api/files/unparsed` | |
| 13 | `file:unrecognized` | `fileUnrecognizedApi` | `POST /api/file/unrecognized` | |
| 14 | `item:dirs` | `itemDirsApi` | `POST /api/item/dirs` | |
| 15 | `item:episodes` | `itemEpisodesApi` | `POST /api/item/episodes` | |
| 16 | `item:facets` | `itemFacetsApi` | `POST /api/items/facets` | 另见 `GET /api/facets`（LAN 形状） |
| 17 | `item:favorite` | `itemFavoriteApi` | `POST /api/item/favorite` | |
| 18 | `item:files` | `itemFilesApi` | `POST /api/item/files` | |
| 19 | `item:get` | `itemGetApi` | `POST /api/items/get` | 桌面形状；LAN 只读见 `GET /api/item` |
| 20 | `item:keys` | `itemKeysApi` | `POST /api/items/keys` | |
| 21 | `item:list` | `itemListApi` | `POST /api/items/query` | 桌面形状（`coverUrl`）；LAN 列表见 `GET /api/items` |
| 22 | `item:merge` | `itemMergeApi` | `POST /api/item/merge` | |
| 23 | `item:rebind` | `itemRebindApi` | `POST /api/item/rebind` | |
| 24 | `item:retype` | `itemRetypeApi` | `POST /api/item/retype` | |
| 25 | `item:retype-detect` | `itemRetypeDetectApi` | `POST /api/item/retype-detect` | |
| 26 | `item:spread-seasons` | `itemSpreadSeasonsApi` | `POST /api/item/spread-seasons` | |
| 27 | `item:unbind` | `itemUnbindApi` | `POST /api/item/unbind` | |
| 28 | `item:update` | `itemUpdateApi` | `POST /api/item/update` | |
| 29 | `lanplay:start` | — | — | 桌面专属：桌面内嵌 LAN 服务开关（ADR 0012）；服务端常开，无开关 |
| 30 | `lanplay:status` | — | — | 桌面专属（服务端就是 HTTP 服务本身；状态看 `/healthz`） |
| 31 | `lanplay:stop` | — | — | 桌面专属 |
| 32 | `library:add` | `libraryAddApi` | `POST /api/library/add` | HTTP 用请求体路径，不弹 dialog |
| 33 | `library:cleanup` | `libraryCleanupApi` | `POST /api/library/cleanup` | `apply:true` 需 `confirm:true` |
| 34 | `library:list` | `libraryListApi` | `GET /api/libraries` | |
| 35 | `library:relocate` | `libraryRelocateApi` | `POST /api/library/relocate` | `apply:true` 需 `confirm:true` |
| 36 | `library:remove` | `libraryRemoveApi` | `POST /api/library/remove` | 需 `confirm:true`；preview 另见 `/preview` |
| 37 | `library:rename` | `libraryRenameApi` | `POST /api/library/rename` | |
| 38 | `library:reorder` | `libraryReorderApi` | `POST /api/library/reorder` | |
| 39 | `library:repair-paths` | `libraryRepairPathsApi` | `POST /api/library/repair-paths` | `apply:true` 需 `confirm:true` |
| 40 | `library:set-organize` | `librarySetOrganizeApi` | `POST /api/library/set-organize` | |
| 41 | `library:set-template` | `librarySetTemplateApi` | `POST /api/library/set-template` | |
| 42 | `llm:test` | `llmTestApi` | `POST /api/llm/test` | |
| 43 | `nfo:recover` | `nfoRecoverApi` | `POST /api/nfo/recover` | `apply:true` 需 `confirm:true` |
| 44 | `nfo:sync` | `nfoSyncApi` | `POST /api/nfo-sync` | 干跑不建任务行 |
| 45 | `organize:apply` | `organizeApplyApi` | `POST /api/organize/apply` | 需 `confirm:true` |
| 46 | `organize:preview` | `organizePreviewApi` | `POST /api/organize/preview` | 不占锁 |
| 47 | `proxy:test` | `proxyTestApi` | `POST /api/proxy/test` | |
| 48 | `resource:fetch` | `resourceFetchApi` | `POST /api/resource/fetch` | 锁「下载海报」 |
| 49 | `scan:start` | `scanStartApi` | `POST /api/scan` | 锁「扫描」 |
| 50 | `scrape:cancel` | `scrapeCancelApi` | `POST /api/scrape/cancel` | |
| 51 | `scrape:keys` | `scrapeKeysApi` | `POST /api/scrape/keys` | 锁「刮削」 |
| 52 | `scrape:pending` | `scrapePendingApi` | `POST /api/scrape` | 锁「刮削」 |
| 53 | `scrape:show` | `scrapeShowApi` | `POST /api/scrape/show` | |
| 54 | `tasks:failures` | `taskFailuresApi` | `GET /api/tasks/:id/failures` | |
| 55 | `tasks:list` | `listTasksApi` | `GET /api/tasks` | |
| 56 | `tasks:retry` | `retryTaskApi` | `POST /api/tasks/:id/retry` | |
| 57 | `tasks:stop` | `stopTaskApi` | `POST /api/tasks/:id/cancel` | |
| 58 | `tmdb:search` | `tmdbSearchApi` | `POST /api/tmdb/search` | |
| 59 | `tmdb:suggest` | `tmdbSuggestApi` | `POST /api/tmdb/suggest` | 锁 + `suggest:progress` |
| 60 | `tmdb:test` | `tmdbTestApi` | `POST /api/tmdb/test` | |
| 61 | `todo:cleanup` | `todoCleanupApi` | `POST /api/todo/cleanup` | |
| 62 | `todo:counts` | `todoCountsApi` | `POST /api/todo/counts` | |
| 63 | `todo:flags` | `todoFlagsApi` | `POST /api/todo/flags` | |
| 64 | `todo:recover` | `todoRecoverApi` | `POST /api/todo/recover` | |
| 65 | `translate:cancel` | `translateCancelApi` | `POST /api/translate/cancel` | |
| 66 | `translate:items` | `translateItemsApi` | `POST /api/translate/items` | 锁「翻译」 |
| 67 | `translate:pending` | `translatePendingApi` | `POST /api/translate` | 锁「翻译」 |
| 68 | `update:check` | `updateCheckApi` | `GET /api/update-check` | 可选；只提示不自动更新 |
| 69 | `window:close` | — | — | 桌面专属（Electron 窗口） |
| 70 | `window:is-maximized` | — | — | 桌面专属 |
| 71 | `window:minimize` | — | — | 桌面专属 |
| 72 | `window:toggle-devtools` | — | — | 桌面专属 |
| 73 | `window:toggle-maximize` | — | — | 桌面专属 |

推送通道（8 个）：`scan:event` / `scrape:progress` / `translate:progress` / `nfo:progress` /
`organize:progress` / `suggest:progress` / `bind:progress` 走服务端 SSE `/api/events`；
`window:state` 是桌面窗口状态，桌面专属、不进 SSE。

## Docker（P4：NAS 打磨）

> 面向普通用户的逐步部署文档在 [`deploy-nas.md`](deploy-nas.md)（群晖 Container Manager / FnOS /
> 路径映射 / 只读卷 / 反代 / 备份升级）。这里只记镜像本身的约定。

```bash
# 在仓库根构建 (需要 Docker daemon); 版本号注入镜像元数据
docker build -f packages/server/Dockerfile \
  --build-arg KURA_VERSION=$(node -p "require('./package.json').version") \
  -t kura-server:local .
# 冒烟 (PUID/PGID 对齐媒体目录属主; 只读卷加 :ro)
docker run --rm -p 48620:8080 -e PUID=1001 -e PGID=1001 \
  -v kura-data:/data -v /volume1/video:/media kura-server:local
curl http://127.0.0.1:48620/healthz
# 取第一次启动生成的 token (用户自己看; 日志不打印 token)
docker exec kura-server cat /data/config.json
```

- 基础镜像 `node:22-bookworm-slim`；构建阶段用 bun 打包服务端单文件 `dist/index.js` 并用 Vite 构建桌面渲染层
  （`apps/desktop/dist`），运行期只需要 Node + ffmpeg/ffprobe + `/app/web` 静态产物 (`KURA_WEB_DIR=/app/web`)。
  用的是**同一份 UI 构建产物**（同一份 `dist/index.html` 与 hash 后的 `/assets/*`），不是第二套页面。
- 镜像内含 ffmpeg/ffprobe（apt `ffmpeg`）；缺 ffmpeg 时 `/api/capabilities` 报 `transcode:false`，直连不受影响。
- **入口脚本 `/usr/local/bin/kura-entrypoint`（`packages/server/entrypoint.sh`）**：
  - 以 root 启动时先 `chown -R $PUID:$PGID /data`（只处理数据目录，**绝不 chown 媒体卷**），
    再用 `setpriv` 以 `PUID:PGID` 降权并 `exec node`（信号直接到进程，PID 1 不留 shell）；
  - 默认 `PUID=1000` / `PGID=1000`；`PUID`/`PGID` 必须是正整数（拒绝 0/非数字）；
  - 已用 `user:` / `--user` 非 root 启动时跳过 chown 直接 exec；
  - `config.json` 仍由应用写成 **0600**（chown 不改模式）。
- **只读卷**：挂 `:ro` 时启动后 `/api/capabilities` 探测出 `organizeAvailable:false` + 原因
  （只读 / 未挂载 / 全部只索引库）；整理预览仍可用、确认应用被禁用；扫描/刮削/播放照常。
  「只索引（`organizeEnabled:false`）」+ 只读卷是合法组合。
- **首建库默认可用**：compose 样例默认 `KURA_BROWSE_ROOTS=/media`，与新示例卷 `- ...:/media` 一致，
  全新安装首次在路径弹窗里就能选 `/media` 下目录（不再出现「没有可浏览根目录」死胡同）。
  `KURA_BROWSE_ROOTS` 可填逻辑路径，列表与建库按 `pathMappings` 换算。
- **镜像元数据与 schema 绑定**：
  - `LABEL org.opencontainers.image.version="${KURA_VERSION}"`（构建参数注入，默认与
    `packages/server/src/version.ts` 同步；`scripts/bump-version.mjs` 会一起改）；
  - `LABEL kura.schema-version="${KURA_SCHEMA_VERSION}"`（当前 `21`，与 `packages/core/src/db/schema.ts`
    的 `SCHEMA_VERSION` 绑定，有测试校验）；
  - `HEALTHCHECK` 调 `http://127.0.0.1:$KURA_PORT/healthz`（只回 `{ok, version, schemaVersion}`，
    不鉴权、不含库信息/密钥/token）。
- **升级前备份 `/data`、桌面/CLI 一起升级**：服务端启动会自动 `migrate()` 把 `kura.db` 升到新 schema；
  旧版桌面/CLI 打开被升级过的库会被 `migrate()` 拒绝（`schema vN > 支持的 vM`）。升级顺序：
  停容器 → 备份 `/data` → 换镜像 → 看 `/healthz` 的 `version`/`schemaVersion` → 桌面/CLI 同步升级。
  SQLite 的 `/data` 必须放本地卷，不要放 SMB/NFS 网络盘直接跑。
- **备份范围**：`/data`（`kura.db` + `resources/` + `translations.db` + `config.json` + `logs/`）；
  `resources/` 与 `translations.db` 是派生缓存，删了可重建。
- 使用 `pathMappings` 时在 `/data/config.json` 里配置 `{from,to}`（不要在容器里 `library relocate` 改库）；
- compose 样例见 [`packages/server/docker-compose.yml`](../../packages/server/docker-compose.yml)：
  `PUID/PGID`、`KURA_BROWSE_ROOTS=/media`、`48620:8080`、`/data` 卷、同路径挂载/路径映射/只读卷示例、`restart`。
  启动后：网页版 `http://<NAS>:48620/?token=<访问 token>`；旧 LAN 播放页 / 手机 PWA
  `http://<NAS>:48620/lan?token=<访问 token>`；`/healthz` 不鉴权。
- 反代（Nginx / Traefik / Caddy）只做 HTTPS 终止与转发：SSE 必须 `proxy_buffering off`
  （响应已带 `X-Accel-Buffering: no`），access log 必须丢掉 query（token 在 URL 里）。
  公网不做；远程请 VPN（WireGuard / Tailscale）。

## 安全边界（须知）

- 访问控制只有一把 token：拿到 token 的人拥有**完整权限**（P2 起：库管理/设置/影视绑定/条目/待办/
  扫描/刮削/翻译/NFO 同步/整理/播放/任务）。
  没有账号、没有权限分级、没有审计追踪；**仅局域网**，不要把 48620 直接映射到公网。
- token 在 URL 里：浏览器历史/书签/反代日志/屏幕分享都可能泄露；脚本优先用 `Authorization: Bearer`，
  反代不记 query，响应已带 `Referrer-Policy: no-referrer`。
- `dataDir/config.json` 仍是 0600；`config:get` / `config:set` 与任何日志只给脱敏值；密钥不写日志/错误体/SSE。
- **响应安全头（P4）**：所有响应（HTML / API / 图片 / 视频 / SSE / 错误 / 静态资产 / `/healthz`）统一带
  `Referrer-Policy: no-referrer` 与 `X-Content-Type-Options: nosniff`（server 层统一 setHeader，处理器再各自兜底）。
- **日志与错误脱敏**：服务端不打印访问日志（URL query 里有 token）；启动日志只说 token 来源，不打印明文 token 或
  带 token 的 URL；异常日志走 `redactSecrets`（替换 token / `?token=` / `Bearer`）；HTTP 错误 JSON
  再经脱敏，非 `AppError` 意外错误一律只回通用 500 `{error:"internal error",code:"INTERNAL"}`，
  不把堆栈/绝对内部路径/凭据带出去。
- 网页版 `/` 与 `/assets/*` 公开（应用外壳，不含库数据）；数据/图片/视频/SSE 与 `/lan` 一律要求 token，
  无/错 token 404。浏览器 token 存 localStorage（旧 sessionStorage 自动迁移）并从地址栏抹掉 query；仍建议脚本用 `Authorization: Bearer`。

## 验证

```bash
bun test packages/core/tests/api.test.ts packages/core/tests/tasks-api.test.ts packages/core/tests/path-map.test.ts
bun test packages/server/tests packages/cli/tests   # 含 P4 security.test.ts / docker-metadata.test.ts
bun test tests/kura-api-guard.test.ts tests/kura-api-ipc.test.ts tests/kura-api-http.test.ts tests/kura-api-http-e2e.test.ts tests/kura-api-routes.test.ts
bun test                                    # 全量离线 (含迁移 v21 / 锁 / SSE / 路径映射 / 管理面 / KuraApi 双传输与静态托管)
pnpm typecheck                              # 含 packages/server/src
```
