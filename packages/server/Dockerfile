#
# Kura 服务端镜像 (ADR 0028 P0–P4)。
# 构建上下文必须是仓库根:  docker build -f packages/server/Dockerfile -t kura-server .
# 版本号注入:  --build-arg KURA_VERSION=$(node -p "require('./package.json').version")
#
# 多阶段构建:
#   1. build: bun 打包服务端单文件 + Vite 构建桌面渲染层 (apps/desktop/dist)
#   2. runtime: Node 22 (node:sqlite) + 系统 ffmpeg/ffprobe
#      托管同一份 Vue 构建产物 (/app/web → `/` 与 `/assets/*`, LAN 播放页在 `/lan`)
# 访问 token 不写进镜像: 运行时由 KURA_TOKEN 或 /data/config.json (0600) 提供。
#
# 运行期以 root 启动只为 entrypoint 能 chown /data 后降权到 PUID/PGID (默认 1000:1000);
# 媒体卷不做 chown (可能只读或属于宿主另一个 uid)。

# ---------- build: 用 bun 打包服务端, 用 Vite 构建同一份渲染层产物 ----------
# 构建阶段固定跑在构建机架构 ($BUILDPLATFORM) 上: 产物是纯 JS 静态文件, 与目标架构无关;
# 多架构构建 (amd64 + arm64) 时不必在模拟的 arm64 里跑 pnpm install / Vite。
FROM --platform=$BUILDPLATFORM oven/bun:1 AS bun
FROM --platform=$BUILDPLATFORM node:22-bookworm-slim AS build
COPY --from=bun /usr/local/bin/bun /usr/local/bin/bun
RUN corepack enable
WORKDIR /app

# workspace 清单 (pnpm --frozen-lockfile 需要全部 importer 的 package.json 对齐)
COPY package.json pnpm-workspace.yaml pnpm-lock.yaml tsconfig.json tsconfig.base.json ./
COPY packages/core/package.json packages/core/package.json
COPY packages/cli/package.json packages/cli/package.json
COPY packages/server/package.json packages/server/package.json
COPY apps/desktop/package.json apps/desktop/package.json

# 服务端依赖 + 桌面渲染层构建依赖 (vite / vue / @vitejs/plugin-vue);
# --ignore-scripts 避免下载 Electron 二进制 (镜像不需要 Electron)
RUN pnpm install --frozen-lockfile --ignore-scripts --filter @kura/server... --filter @kura/desktop...

COPY packages/core/src packages/core/src
COPY packages/server/src packages/server/src
COPY apps/desktop/index.html apps/desktop/index.html
COPY apps/desktop/public apps/desktop/public
COPY apps/desktop/vite.config.ts apps/desktop/vite.config.ts
COPY apps/desktop/tsconfig.json apps/desktop/tsconfig.json
COPY apps/desktop/src apps/desktop/src
RUN pnpm --filter @kura/server build \
  && pnpm --filter @kura/desktop build:renderer

# ---------- runtime: Node 22 + ffmpeg/ffprobe + setpriv (util-linux) ----------
# 不带 --platform: 跟随目标平台 (多架构构建时每个平台各出一份, apt 装对应架构的 ffmpeg)。
FROM node:22-bookworm-slim AS runtime
# 版本与 schema 版本 (镜像元数据; 与 packages/server/src/version.ts、db/schema.ts 同步)
ARG KURA_VERSION=0.6.84
ARG KURA_SCHEMA_VERSION=21
LABEL org.opencontainers.image.title="Kura Server" \
      org.opencontainers.image.description="Kura 自托管服务端 (仅局域网、单用户、访问 token 门槛)" \
      org.opencontainers.image.version="${KURA_VERSION}" \
      kura.schema-version="${KURA_SCHEMA_VERSION}"

RUN apt-get update \
  && apt-get install -y --no-install-recommends ffmpeg ca-certificates util-linux \
  && rm -rf /var/lib/apt/lists/* \
  && mkdir -p /data /app/web
WORKDIR /app
COPY --from=build /app/packages/server/dist/index.js /app/index.js
COPY --from=build /app/apps/desktop/dist /app/web
COPY packages/server/entrypoint.sh /usr/local/bin/kura-entrypoint
RUN chmod +x /usr/local/bin/kura-entrypoint

ENV NODE_ENV=production \
    KURA_DATA_DIR=/data \
    KURA_PORT=8080 \
    KURA_HOST=0.0.0.0 \
    KURA_WEB_DIR=/app/web \
    PUID=1000 \
    PGID=1000

EXPOSE 8080
VOLUME ["/data"]

# 不鉴权的健康检查: 只回 {ok, version, schemaVersion}, 不含库内容/密钥。
HEALTHCHECK --interval=30s --timeout=5s --start-period=10s --retries=3 \
  CMD node -e "fetch('http://127.0.0.1:' + (process.env.KURA_PORT || '8080') + '/healthz').then((r) => process.exit(r.ok ? 0 : 1)).catch(() => process.exit(1))"

ENTRYPOINT ["/usr/local/bin/kura-entrypoint"]
CMD ["node", "/app/index.js"]
