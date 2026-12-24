#!/bin/sh
# Kura 服务端容器入口 (ADR 0028 P4)。
#
# PUID/PGID (默认 1000:1000):
#  - 以 root 启动容器时: 只 chown /data (db/resources/translations/config/logs) 到 PUID:PGID，
#    然后用 setpriv 降权并以同一 PID exec 服务进程 (信号直达 node, 不留 shell 回收问题)。
#  - **绝不 chown 媒体卷**: 媒体卷可能只读 (:ro)，也可能属于宿主 NAS 的另一个 uid；
#    要整理就通过 PUID/PGID (或 compose user:) 对齐宿主上拥有媒体目录的 uid/gid。
#  - 已经以非 root 启动 (docker --user / compose user:) 时不再 chown，直接 exec。
#  - config.json 的模式 (0600) 不受 chown 影响; 由应用自己确保落盘权限。
set -eu

PUID="${PUID:-1000}"
PGID="${PGID:-1000}"

fail() {
  echo "[kura-server] entrypoint: $*" >&2
  exit 2
}

case "$PUID" in ''|*[!0-9]*) fail "PUID 必须是正整数 (收到: '$PUID')" ;; esac
case "$PGID" in ''|*[!0-9]*) fail "PGID 必须是正整数 (收到: '$PGID')" ;; esac
[ "$PUID" -gt 0 ] || fail "PUID 不能是 0 (服务不允许以 root 运行)"
[ "$PGID" -gt 0 ] || fail "PGID 不能是 0 (服务不允许以 root 组运行)"
[ "$#" -gt 0 ] || fail "没有要执行的命令"

if [ "$(id -u)" -eq 0 ]; then
  data_dir="${KURA_DATA_DIR:-/data}"
  if [ ! -d "$data_dir" ]; then
    mkdir -p "$data_dir"
  fi
  # 只处理数据目录; 媒体卷不 chown。
  chown -R "$PUID:$PGID" "$data_dir"
  export HOME="${HOME_OVERRIDE:-/tmp}"
  # setpriv 用数字 uid/gid, 不依赖 /etc/passwd 里存在同名用户。
  exec setpriv \
    --reuid="$PUID" \
    --regid="$PGID" \
    --clear-groups \
    --inh-caps=-all \
    --bounding-set=-all \
    --no-new-privs \
    -- "$@"
fi

# 非 root 启动: 无法 chown, 直接运行; 若 PUID/PGID 与当前不一致只提示, 不阻断。
if [ "$(id -u)" != "$PUID" ] || [ "$(id -g)" != "$PGID" ]; then
  echo "[kura-server] entrypoint: 容器已以非 root ($(id -u):$(id -g)) 启动, 忽略 PUID/PGID=$PUID:$PGID" >&2
fi
exec "$@"
