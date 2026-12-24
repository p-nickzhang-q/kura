# 服务端 (`packages/server`) — P0 只读播放 + P1 任务型写操作 / SSE / 租约

> ADR 0017 的分期落地进度：**P0**（服务端骨头 + 只读浏览/播放 + token 门槛）与
> **P1**（任务型写操作 + `/api/tasks` + SSE `/api/events` + 跨进程长任务锁 schema v21）。
> 库管理/设置/映射表/影视域绑定等 P2 管理面、Vue 双传输 P3 还没做。
> 为什么这样做见 [ADR 0017](../ADR/0017-服务端与网页版.md)。

## 它是什么

- **第三个宿主**（与桌面 Electron 主进程、CLI 并列），加载同一份 `packages/core` 和同一个 `kura.db`；
  `node:sqlite` + 系统 `ffmpeg`/`ffprobe`，默认监听 `0.0.0.0:8080`。
- 传输无关的只读/播放能力在 `packages/core/src/api/`（service 层），桌面内嵌 LAN
  (`startLanServer`) 与 `packages/server` 共用同一份 HTTP 处理器 (`handleKuraRequest`)：
  路由、token 校验、Range/ETag、转码/HLS 参数、播放进度口径**只有一份实现**，桌面端行为不变。
- 任务型写操作（scan / scrape / nfo sync / translate / organize / tasks）也在同一目录的
  `api/tasks.ts`，桌面 IPC 与服务端路由都是它的薄壳；事件通过宿主注入的 sink 走
  （桌面 `webContents.send`、服务端 SSE）；长任务互斥走 `api/locks.ts` 的跨进程租约。
- 网页就是现有的内联 LAN 播放页（`LAN_PLAYER_PAGE`），含 PWA manifest / sw.js / 图标路由。
- **Android App 零改动**：填 `http://<NAS>:48620` + token 即可（App 只认 baseUrl + token）。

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
| `KURA_BROWSE_ROOTS` | — | 预留给 P2 的目录浏览白名单（P0 未使用） |

### 访问 token（等同密码）

- 来源优先级：**`KURA_TOKEN` 环境变量 > `config.json` 的 `serverToken` > 首次启动生成并写入
  `config.json`（0600）**。与桌面内嵌 LAN 的 `lanToken` 不通用，但同一套算法/常时间校验
  （`isValidLanToken`）。
- 请求方式：`?token=<token>`（浏览器 / Android / 播放器）或 `Authorization: Bearer <token>`
  （脚本/agent；服务端额外支持，桌面内嵌 LAN 仍只认 query）。
- **无 token / 错 token 一律 404**（先鉴权再路由，不泄露路由与资源是否存在）；
  公开静态资产（`/icons/*`、`/apple-touch-icon.png`、`/sw.js`）按 `findLanPublicAsset` 在鉴权前分流。
- **不打印 token**：启动日志只说 token 来源，不打印明文或带 token 的 URL；`/healthz` 不含 token；
  `/data/config.json` 是用户自己查看 token 的唯一地方（`docker exec kura-server cat /data/config.json`）。
- 轮换：改 `KURA_TOKEN` 或改 `config.json` 的 `serverToken` 后重启即可，旧链接/Android 配置立即失效。
- **公网明确不做**：仅局域网（含 Docker 网桥）；远程请套 VPN 或你自己的反代 + HTTPS。
  反代请配置 access log 不记 query（token 在 URL 里），页面响应已带 `Referrer-Policy: no-referrer`。

## 路由（P0 只读播放）

沿用现有 LAN 路径（`?token=` 或 Bearer 鉴权；未知/无 token 一律 404）：

| 方法 | 路径 | 说明 |
|---|---|---|
| GET/HEAD | `/`、`/index.html` | 内联 LAN 播放页（带 token 访问；内嵌 manifest 链接含当前 token） |
| GET | `/manifest.webmanifest` | PWA manifest（`start_url` 带 token；需鉴权） |
| GET/HEAD | `/icons/icon-192.png`、`/icons/icon-512.png`、`/icons/icon-maskable-512.png`、`/apple-touch-icon.png`、`/sw.js` | 公开静态资产（不鉴权，仅固定路径） |
| GET/HEAD | `/api/items` | 条目列表（筛选/分页/封面/播放聚合；与桌面 LAN 同形 JSON） |
| GET/HEAD | `/api/item?key=` | 条目详情 + 文件列表 + 探测编码 + 进度 |
| GET/HEAD | `/api/facets` | 筛选候选值（limit 1..200，默认 80） |
| GET/HEAD | `/api/capabilities` | 宿主能力；服务端在 `{ffmpeg, ffprobe, transcode}` 外报 `revealInFolder:false` |
| GET/HEAD | `/image?key=&kind=cover\|panorama`（别名 `/api/image`） | 封面/展开图（ETag/304/Last-Modified；服务端额外提供 `/api/image` 别名） |
| GET/HEAD | `/video/:fileId` | 已登记视频文件流（Range/If-Range/ETag/If-None-Match/304/416 与桌面完全一致） |
| GET/HEAD | `/transcode/:fileId` | 按需转码 H.264/AAC fMP4 流（`mode=copy` 为原文件重封装） |
| GET/HEAD | `/hls/:fileId/index.m3u8`、`/hls/:fileId/seg/:index.ts` | HLS 按需转码（ADR 0016） |
| POST | `/playback` | 写播放进度（唯一写入口，只写 `playback_progress`；GET/HEAD 405） |
| GET/HEAD | `/api/resource?name=<sha1>.<ext>` | 图片缓存资源（仅服务端；白名单 `^[a-f0-9]{8,64}\.(jpg\|jpeg\|png\|webp\|gif)$`，限定在 `dataDir/resources` 内） |
| GET/HEAD | `/healthz` | **不鉴权**，只回 `{ok, version, schemaVersion}`，不含库内容/密钥/token |

P0 没有的（后续期）：任何 GET 都不改库（唯一写入口 `POST /playback`）；库/刮削来源/设置/影视域
绑定等 P2 管理面写操作。

## 路由（P1 任务型写操作 + SSE）

全部是**服务端专属**（桌面内嵌 LAN 不新增这些路由，只读 + `POST /playback` 不变）。
同样先鉴权再路由：无/错 token 一律 **404**（不泄露路由存在）。只接受 POST 的端点对
`GET/HEAD` 回 **405 + `Allow: POST`**；`/api/tasks` 系列对 `POST` 回 405。任何 GET 都不改库。

### 任务

| 方法 | 路径 | 说明 |
|---|---|---|
| GET | `/api/tasks?limit=20` | 任务列表（最近 `limit` 条，1..200，默认 20）→ `{ tasks: TaskRow[] }` |
| GET | `/api/tasks/:id?failureLimit=200` | 任务详情 + 失败项 → `{ task, failures }`（失败项来自任务 jsonl 日志，`limit` 1..1000） |
| POST | `/api/tasks/:id/cancel` | 停止任务（= IPC `tasks:stop`）→ `{ stopped, reason }`；`queued` 直接改状态，`running` 只能中断**本进程**发起的那一个（别的宿主发起的回 400 并说明） |
| POST | `/api/tasks/:id/retry` | 重跑历史任务（= IPC `tasks:retry`，body `{ onlyFailed?: boolean }`）→ `{ taskId, type, count }`。`onlyFailed` 读原任务 jsonl 里的失败番号只重跑那些；支持 `scrape.pending` / `scrape.keys` / `translate.pending` / `translate.items` / `nfo.sync`，其它类型回 400 |

### 任务写入口

返回形状与桌面同名 IPC handler 一致（同一份 service 函数）：

| 方法 | 路径 | body | 对应 IPC / service |
|---|---|---|---|
| POST | `/api/scan` | `{ libraryId, force? }` | `scan:start` / `scanStartApi` → `ScanReport`（长任务锁「扫描」） |
| POST | `/api/scrape` | `{ limit? }` | `scrape:pending` / `scrapePendingApi` → `ScrapePendingResult`（写一条 `scrape.pending` 任务行） |
| POST | `/api/scrape/cancel` | — | `scrape:cancel` → `{ cancelled }` |
| POST | `/api/nfo-sync` | `{ libraryId?, number?, numbers?, apply?, includeUnscraped?, writeOnly? }` | `nfo:sync` / `nfoSyncApi`（`apply` 不为 true 时干跑、不建任务行） |
| POST | `/api/translate` | `{ limit? }` | `translate:pending` / `translatePendingApi`（未配置 LLM/未开翻译回 400 `NEEDS_INPUT`） |
| POST | `/api/translate/cancel` | — | `translate:cancel` → `{ cancelled }` |
| POST | `/api/organize/preview` | `{ libraryId }` | `organize:preview` / `organizePreviewApi`（只算计划，不改任何东西，不占锁） |
| POST | `/api/organize/apply` | `{ libraryId, confirm: true }` | `organize:apply` / `organizeApplyApi` → `{ ...report, taskId }` |

**`organize/apply` 必须显式 `confirm: true`**（HTTP 不弹窗；对应桌面那个确认弹窗，ADR 0002 决策 5）。
缺 `confirm`、`confirm:false` 或 `confirm:"true"`（字符串）一律 **400**，不建任务行、不动磁盘。
`preview` 与 `apply` 的计划出自同一份 `organize` / `organizeVideo`（同一个 `Plan`），不是两套算法。

### 错误码映射

所有错误体是 `{ error, code, exitCode, details? }`（`code` 是 `EXIT` 的名字，`exitCode` 是数值）：

| `AppError` 退出码 | HTTP | 典型场景 |
|---|---|---|
| `USAGE` (2) | 400 | 参数非法、`confirm` 缺失、任务已结束还取消/重跑、任务类型不支持重跑 |
| `NEEDS_INPUT` (4) | 400 | 未配置 LLM / 未开启翻译 |
| `RETRYABLE` (3) | **409** | 另一个宿主（桌面版或另一个请求）正持有长任务锁 |
| `NOT_FOUND` (5) | 404 | 库 / 任务不存在 |
| `INTERNAL` (10) | 500 | bug |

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

## 跨进程长任务锁（schema v21）

桌面版与服务端（以后还有 CLI）可以同时开同一个 `kura.db`，而 `organize` 是唯一不可逆的动作。
互斥靠 `locks(name pk, owner_pid, host, acquired_at, heartbeat_at)` 一张租约表（只在迁移里追加，v20→v21 幂等）：

- **一把全局锁**：`name = 'long-task'`，`scan` / `organize` / `nfo sync` / `translate` / `scrape`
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

## Docker

```bash
# 在仓库根构建 (需要 Docker daemon)
docker build -f packages/server/Dockerfile -t kura-server:local .
# 冒烟
docker run --rm -p 48620:8080 -v kura-data:/data kura-server:local
curl http://127.0.0.1:48620/healthz
# 取第一次启动生成的 token (用户自己看)
docker run --rm -v kura-data:/data kura-server:local cat /data/config.json
```

- 基础镜像 `node:22-bookworm-slim`；构建阶段用 bun 打包成单文件 `dist/index.js`，运行期只需要 Node + ffmpeg/ffprobe。
- 镜像内含 ffmpeg/ffprobe（apt `ffmpeg`）；缺 ffmpeg 时 `/api/capabilities` 报 `transcode:false`，直连不受影响。
- 以非 root 用户 `node`（uid 1000）运行；`/data` 已 chown。媒体卷推荐按宿主 uid 对齐（compose 里 `user:` 或宿主 `chown`）。
- compose 样例见 [`packages/server/docker-compose.yml`](../../packages/server/docker-compose.yml)：`/data` 卷 + 同路径媒体卷挂载；
  宿主端口示例 `48620:8080`。
- 数据目录 `/data` 里是 `kura.db`、`resources/`、`translations.db`、`config.json`(0600)、`logs/`。

## 安全边界（须知）

- 访问控制只有一把 token：拿到 token 的人拥有**完整权限**（P1 起：扫描/刮削/翻译/NFO 同步/
  整理/取消与重跑任务；P2 之后是完整管理权）。
  没有账号、没有权限分级、没有审计追踪；**仅局域网**，不要把 48620 直接映射到公网。
- token 在 URL 里：浏览器历史/书签/反代日志/屏幕分享都可能泄露；脚本优先用 `Authorization: Bearer`，
  反代不记 query，响应已带 `Referrer-Policy: no-referrer`。
- `dataDir/config.json` 仍是 0600；`config:get`（后续期接口）与任何日志只给脱敏值。

## 验证

```bash
bun test packages/core/tests/api.test.ts packages/core/tests/tasks-api.test.ts packages/server/tests
bun test                                    # 全量离线 (含迁移 v21 / 锁 / SSE)
pnpm typecheck                              # 含 packages/server/src
```
