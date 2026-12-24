# NAS 部署与升级（Kura 服务端）

> 面向普通 NAS 用户的分步说明：群晖 Container Manager（DSM）、FnOS、或任意装了 Docker / Compose 的 Linux。
> 服务端定位见 [ADR 0028](../ADR/0028-服务端与网页版.md) 与 [`server.md`](server.md)：
> **单用户、仅局域网、访问 token 等同密码；不提供账号体系，不直接暴露公网。**
> 远程访问请走 VPN（WireGuard / Tailscale 等）或只在局域网内用。

## 1. 最快上手（Docker Compose）

准备两样东西：NAS 上的**媒体目录**（例如 `/volume1/video`）和一份 compose。仓库自带样例
[`packages/server/docker-compose.yml`](../../packages/server/docker-compose.yml)。

```bash
# 在仓库根（或把 packages/server/docker-compose.yml 拷到 NAS 上，按需改 build/paths）
# 1) 改媒体目录（样例用环境变量 KURA_MEDIA_DIR，默认 /volume1/video）
KURA_MEDIA_DIR=/volume1/video docker compose -f packages/server/docker-compose.yml up -d --build
# 2) 健康检查（不鉴权，只回 {ok, version, schemaVersion}）
curl http://127.0.0.1:48620/healthz
# 3) 看首次启动生成的访问 token（用户自己看；程序日志不会打印它）
docker exec kura-server cat /data/config.json
```

如果不用 compose，等价的最小 `docker run`：

```bash
docker run -d --name kura-server \
  -p 48620:8080 \
  -e PUID=1000 -e PGID=1000 \
  -e KURA_BROWSE_ROOTS=/media \
  -v kura-data:/data \
  -v /volume1/video:/media \
  --restart unless-stopped \
  kura-server:0.6.76
```

- **端口**：容器内固定 `8080`，宿主映射建议 `48620:8080`（与桌面内嵌 LAN 默认端口同号，好记）。
  手机/浏览器访问地址是 `http://<NAS 地址>:48620`。
- **`/data`**：放 `kura.db`、`resources/`、`translations.db`、`config.json`（0600）、`logs/`。
  用本地卷（named volume 或 NAS 本地盘路径），**不要把 `/data` 放在 SMB/NFS 网络盘上直接跑 SQLite**。
- **媒体卷**：只放影片/NFO/图片，可以很大；不要放数据库。

### 1.1 首次打开

1. 浏览器打开 `http://<NAS 地址>:48620/?token=<访问 token>`。
   - 页面读到 `?token=` 后会存进当前浏览器的 `localStorage`（键 `kura.token`），并用 `history.replaceState` 把它
     **从地址栏抹掉**；关掉浏览器重开仍有效（旧版本 `sessionStorage` 里的 token 会自动迁移；token 不落 console、不进日志）。
   - token 来源优先级：`KURA_TOKEN` 环境变量（可在 compose 里取消注释）> `/data/config.json` 里
     自动生成的 `serverToken`。首次启动没有两者时会生成随机 token 并写入 0600 的 `config.json`。
   - token 等同密码：拿到 token 就有完整管理权限，且持久化在该浏览器的 profile 里。不要发到聊天/截图里；
     共用电脑、换设备或怀疑泄露时，清除该站点的浏览器数据，或改 `KURA_TOKEN` / `config.json` 的
     `serverToken` 后重启容器即可轮换（旧链接与旧 Android 配置立刻失效）。
2. 网页版就是完整管理面：库管理、扫描、刮削、翻译、影视域绑定、待办、整理（预览 → 确认 apply）、
   设置、目录浏览、播放与进度。
3. 手机播放页 / PWA：`http://<NAS 地址>:48620/lan?token=<访问 token>`（manifest 的 `start_url`
   也指向它）；Android App 填 baseUrl `http://<NAS 地址>:48620` + 同一个 token，**App 零改动**。
4. 桌面/脚本走 API 推荐 `Authorization: Bearer <token>`，不让 token 进入 URL 历史或反代日志。

### 1.2 首次建库不用再配目录（默认 `KURA_BROWSE_ROOTS=/media`）

样例 compose 默认把 `KURA_BROWSE_ROOTS` 设成 `/media`，并挂了
`- ${KURA_MEDIA_DIR:-/volume1/video}:/media`。所以全新安装也能：

1. 打开网页 → 库管理 → 添加媒体库；
2. 路径弹窗会列出 `/media` 下的目录，点选后保存（`root` 存成 `/media/...`，库里存的就是这个逻辑路径）；
3. 到待办页点扫描 / 刮削 / 整理。

如果没配 `KURA_BROWSE_ROOTS` 也没有任何已配置库根，路径浏览会提示「没有允许浏览的根目录」——
这时要么给它设一个允许根，要么在弹窗里直接手输路径。默认样例已经帮你填好了 `/media`。

### 1.3 `PUID` / `PGID`（媒体卷权限）

- 镜像入口脚本先以 root 把 `/data` chown 给 `PUID:PGID`，再用 `setpriv` 降权运行服务（exec，
  信号直接到 node）。默认 `1000:1000`。**媒体卷不会被 chown**（可能是只读，也可能属于宿主别的用户）。
- 媒体目录需要**读写**权限的只有：整理（移动/改名/写 NFO/复制图片）与 `nfo sync`。
  只读播放/扫描/刮削只需要读权限。
- 用 NAS 上拥有该媒体目录的 uid/gid 启动容器：
  - 群晖：媒体共享目录常见属主 `1026:100`（`video` 组）或你自己建的用户的 uid；在
    Container Manager 的「环境」里设 `PUID=1026`、`PGID=100`（以 `ls -n` / `stat` 实际结果为准）。
  - FnOS：常见 `1000:1000`，改成实际拥有 `/vol1/...` 媒体目录的 uid/gid。
- 如果你在 compose 里写了 `user: "1026:100"`，容器会跳过 chown 直接以该用户运行；此时 `/data`
  卷必须已经属于该用户（否则建库会报权限错误）。

## 2. 路径：同路径挂载 vs 路径映射

库里 (`libraries.root` / `media_files.path`) 永远存**逻辑路径**（NAS 上看到的绝对路径）。
容器里真实能读到的路径可以用 `pathMappings` 换算，**不改数据库里的绝对路径**。

### 2.1 同路径挂载（推荐给从零在 NAS 上用的库）

宿主路径与容器路径一字不差，不需要任何映射：

```yaml
environment:
  KURA_BROWSE_ROOTS: /volume1/video
volumes:
  - /volume1/video:/volume1/video
```

在路径弹窗里选 `/volume1/video/...` 建库即可。以后在桌面/CLI 打开同一个 `kura.db` 也能直接认路径。

### 2.2 路径映射（容器内路径与 NAS 路径不同 / 已有老库）

例如 NAS 上路径是 `/volume1/video`，容器里挂到了 `/media`：

```yaml
environment:
  KURA_BROWSE_ROOTS: /volume1/video   # 也可以填 /media；逻辑路径会按映射换算
volumes:
  - /volume1/video:/media
```

在 `/data/config.json`（0600）里加：

```json
{
  "pathMappings": [
    { "from": "/volume1/video", "to": "/media" }
  ]
}
```

（也可以在网页「设置」里保存 `pathMappings`，落盘仍是 0600。多个前缀时**最长前缀优先**，
只在路径分隔符边界匹配：`/volume1/video` 不会匹配 `/volume1/video2`。）

- 用映射时：**不要在容器里跑 `kura library relocate` 去“改库”** —— 那会把 `/media/...` 这种
  容器路径写进 `kura.db`，回到桌面就全错了。`relocate` 只用于真的换盘/换根。
- 刚在服务端新建的库用 `/media` 做 root 时，库里存的就是 `/media`，其实不需要 `pathMappings`；
  只有「库里存的是 NAS 逻辑路径（如 `/volume1/video/...`）」时才需要映射。
- 从 Windows 桌面把库搬到 NAS：`media_files.path` 里是 `D:\视频\...`，在 Linux 上不成立。
  **不要直接拷 `kura.db` 就完事**。两条正路：
  (a) 在服务端重新 `library add` 新媒体库根 → `scan` → 如果盘上有 NFO / `poster.jpg`，
  再 `nfo sync` / 从 NFO 恢复即可捞回元数据；(b) 用 `library repair-paths` / `relocate` 改前缀。
- 群晖 Container Manager 的「添加文件夹」里：装载路径写容器内路径（例如 `/media`），
  文件/文件夹写宿主路径（`/volume1/video`）。成员权限按需给读/写。FnOS 的 Docker 页面同理
  （宿主 `/vol1/1000/video` 可同路径挂载，或挂 `/media` 再配映射）。

## 3. 只读媒体卷与 `organizeAvailable`

把媒体卷挂成只读（compose 里在 `:` 后加 `ro`；`docker run` 用 `-v /volume1/video:/media:ro`）：

- 启动后 `/api/capabilities` 会探测并返回 `organizeAvailable:false` + `organizeReason`
  （如「媒体卷是只读的（无法移动文件或写 NFO）」），网页会把「整理应用」禁用、仍可预览计划；
  扫描 / 刮削 / 播放 / NFO 预览照常。
- 只读卷 + 库的「只索引（`organizeEnabled:false`）」是合法组合。
- 要真正整理（移动/改名/写 NFO/复制图片）或 `nfo sync --apply`，媒体卷必须可写且容器内
  `PUID:PGID` 对它有写权限；只读时这些动作会明确报错，不会动磁盘。
- `KURA_BROWSE_ROOTS` 只影响目录浏览与建库白名单，不会把只读卷变可写。

## 4. 群晖 Container Manager / FnOS 注意点

- **端口映射**：容器端口 `8080`，宿主推荐 `48620`。别映射到公网 80/443 直接暴露。
- **不要嵌在 iframe 里用**：用浏览器新标签页直接打开 `http://<NAS>:48620/?token=...`。
  群晖 Container Manager 的「快捷方式」本质是 DSM 里套 iframe，全屏/媒体播放/剪贴板/SSE
  长连接在 iframe 里容易受限或弹权限；打不开快捷方式时直接复制地址到新标签页。
- **媒体卷权限**：Container Manager 的文件夹挂载要勾选读写（要整理时）；确认 `PUID/PGID`
  对应宿主机拥有媒体目录的 uid/gid。只读卷请显式设为只读，不要靠权限报错来「凑合只读」。
- **SMB/NFS 媒体卷**：`fs.watch` 在网络盘上不可靠，服务端本来就不做 watch；另外 SMB/NFS 的权限
  映射、符号链接、inotify 都不如本地盘，但只读播放/扫描/整理走普通文件挂载通常可用。
  想让 NAS 自动定时扫描，用 NAS 的计划任务/cron 调 CLI 或 API，服务端不内置 cron。
  映射了 NFS 的媒体卷若启用整理，注意 `root_squash` 会让容器降权后的 uid 写不了盘。
- **数据库不要放网络盘**：`/data` 里的 SQLite 放本地 named volume / 本地盘路径。
- **FnOS**：路径常见 `/vol1/1000/...`；Docker 页面的环境变量、端口、存储挂载与 compose 等价。
  如果 UI 里没有 `build`，先在别处 `docker build` 或拉镜像，本地镜像标签与 `image:` 对齐即可。

## 5. 反向代理（HTTPS 终止）

服务端只提供 HTTP + token，**不内置 TLS、不做公网鉴权**。远程访问首选 VPN（WireGuard / Tailscale）；
如果确实要在局域网内套反代做 HTTPS/域名，只需记住三点：

1. **SSE 必须关缓冲**：`/api/events` 已带 `X-Accel-Buffering: no` 与 `Cache-Control: no-store`，
   但 Nginx 仍要 `proxy_buffering off`（以及足够长的 `proxy_read_timeout`），否则任务进度不实时。
2. **反代访问日志必须丢 query**：token 在 `?token=` / 图片与 SSE URL 里。不要把 `$request` / `$request_uri`
   写进 access log；用 `$uri`（已去掉 query），或直接关闭该站点 access log。
3. **HTTPS 终止在反代**，内部回源到 `127.0.0.1:48620` 或容器名 `kura-server:8080`。
   页面响应已带 `Referrer-Policy: no-referrer` 与 `X-Content-Type-Options: nosniff`。

Nginx 样例：

```nginx
# 日志只记路径 (不记 query): 不要用 $request / $request_uri
log_format kura_noquery '$remote_addr - $remote_user [$time_local] "$request_method $uri $server_protocol" '
                        '$status $body_bytes_sent "$http_referer" "$http_user_agent"';

server {
  listen 443 ssl;
  server_name kura.example.lan;

  ssl_certificate     /etc/nginx/certs/kura.crt;
  ssl_certificate_key /etc/nginx/certs/kura.key;

  access_log /var/log/nginx/kura.access.log kura_noquery;

  location / {
    proxy_pass http://127.0.0.1:48620;
    proxy_http_version 1.1;
    proxy_set_header Host $host;
    proxy_set_header X-Forwarded-Proto $scheme;

    # SSE (/api/events) 与视频/转码流不能缓冲
    proxy_buffering off;
    proxy_cache off;
    proxy_read_timeout 1h;
    proxy_set_header Connection "";
  }
}
```

注意：反代本身、浏览器历史、书签、屏幕分享仍可能看到 URL 里的 token；脚本/Android 用
`Authorization: Bearer`，浏览器首次带 `?token=` 打开后页面会自动把 query 从地址栏抹掉。
**不要把 48620 或反代直接映射到公网**；公网请走 VPN。

## 6. 备份、升级与 schema 版本

`/data` 里的东西是「库索引 + 配置 + 缓存」：`kura.db`（真源）、`config.json`（含密钥/token，0600）、
`resources/`（派生图片，可重下）、`translations.db`（派生翻译缓存，可重翻）、`logs/`。

### 6.1 备份 `/data`

```bash
# 建议先停容器，避免拷到 WAL 中间态
docker compose -f packages/server/docker-compose.yml stop kura
docker run --rm -v kura-data:/data -v "$PWD:/backup" alpine \
  tar czf /backup/kura-data-$(date +%Y%m%d-%H%M%S).tgz -C /data .
docker compose -f packages/server/docker-compose.yml start kura
```

- 备份文件里有 `config.json` 的密钥与 token，按机密保管。
- 媒体文件（影片/NFO/图片）在媒体卷里，按你自己的 NAS 备份策略走；`resources/` 只是缓存，
  丢了可重下。
- 恢复：停容器 → 把备份内容解回 `/data`（注意保持 `config.json` 0600、属主与 `PUID:PGID` 一致）→ 启容器。

### 6.2 升级顺序（镜像版本 ↔ schema 版本绑定）

镜像带元数据标签：

- `org.opencontainers.image.version` = 镜像版本（构建参数 `KURA_VERSION`，例如 `0.6.76`）；
- `kura.schema-version` = 该镜像内置的数据库 schema 版本（当前 `21`）。

启动时服务端会自动 `migrate()` 把 `/data/kura.db` 升到镜像支持的 schema，并把版本打到
`/healthz` 的 `schemaVersion`（同时 `version` 是应用版本）。**schema 版本跟着应用版本走：
新镜像可能迁移数据库，而旧版桌面/CLI 打开被迁移过的库会被 `migrate()` 明确拒绝**
（`数据库是这个程序更新的版本建的 (schema vN, 当前支持到 vM)。请装回新版`），所以：

1. **升级前先备份 `/data`**（见上），并停容器；
2. 换新镜像（pull 或 `docker compose ... up -d --build`，`KURA_VERSION` 对齐）；
3. 启容器，看 **`GET /healthz`** 的 `version` 与 `schemaVersion`：确认服务端已升到预期版本、
   schema 已是新版本；`docker inspect` 也能看 `kura.schema-version` 标签；
4. **把共用同一份 `kura.db` 的桌面版 / CLI 一起升级**到同版本或更新版本（不要留旧桌面去开新库）；
5. 如果升级后想回退：必须停容器 → 恢复备份的 `/data` → 再换回旧镜像。SQLite 迁移不可逆。

发版说明里请写明本次镜像版本与 schema 版本（当前 schema v21）；加新迁移时必须同步更新
`packages/server/Dockerfile` 的 `KURA_SCHEMA_VERSION`（有测试守着它和 `db/schema.ts` 一致）。
