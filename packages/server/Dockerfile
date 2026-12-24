#
# Kura 服务端镜像 (ADR 0017 P0)。
# 构建上下文必须是仓库根:  docker build -f packages/server/Dockerfile -t kura-server .
#
# 单容器、Node 22 (node:sqlite) + 系统 ffmpeg/ffprobe; 启动入口是打包好的单文件
# packages/server/dist/index.js (bun build --target=node, 运行期不需要 bun/pnpm)。
# 访问 token 不写进镜像: 运行时由 KURA_TOKEN 或 /data/config.json (0600) 提供。

# ---------- build: 用 bun 打包 TS, 用 pnpm 只装 @kura/server 需要的依赖 ----------
FROM node:22-bookworm-slim AS build
COPY --from=oven/bun:1 /usr/local/bin/bun /usr/local/bin/bun
RUN corepack enable
WORKDIR /app

# workspace 清单 (pnpm --frozen-lockfile 需要全部 importer 的 package.json 对齐)
COPY package.json pnpm-workspace.yaml pnpm-lock.yaml tsconfig.json tsconfig.base.json ./
COPY packages/core/package.json packages/core/package.json
COPY packages/cli/package.json packages/cli/package.json
COPY packages/server/package.json packages/server/package.json
COPY apps/desktop/package.json apps/desktop/package.json

RUN pnpm install --frozen-lockfile --ignore-scripts --filter @kura/server...

COPY packages/core/src packages/core/src
COPY packages/server/src packages/server/src
RUN pnpm --filter @kura/server build

# ---------- runtime: Node 22 + ffmpeg/ffprobe, 非 root ----------
FROM node:22-bookworm-slim AS runtime
RUN apt-get update \
  && apt-get install -y --no-install-recommends ffmpeg ca-certificates \
  && rm -rf /var/lib/apt/lists/* \
  && mkdir -p /data \
  && chown -R node:node /data
WORKDIR /app
COPY --from=build /app/packages/server/dist/index.js /app/index.js

ENV NODE_ENV=production \
    KURA_DATA_DIR=/data \
    KURA_PORT=8080 \
    KURA_HOST=0.0.0.0

EXPOSE 8080
VOLUME ["/data"]

# 非 root 运行 (node 用户 uid 1000)。媒体卷通常由宿主某个 uid 拥有:
# 要么用 `user:` / `--user` 对齐, 要么在宿主上保证该 uid 可读 (P0 只读播放只需要读权限;
# 后续 organize / nfo sync 写媒体目录时需要对应写权限)。
USER node

# 不鉴权的健康检查: 只回 {ok, version, schemaVersion}, 不含库内容/密钥。
HEALTHCHECK --interval=30s --timeout=5s --start-period=10s --retries=3 \
  CMD node -e "fetch('http://127.0.0.1:' + (process.env.KURA_PORT || '8080') + '/healthz').then((r) => process.exit(r.ok ? 0 : 1)).catch(() => process.exit(1))"

CMD ["node", "/app/index.js"]
