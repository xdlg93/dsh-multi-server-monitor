#!/bin/sh
# 远端定时快照：在远程 Linux 主机上运行 remote-probe.sh，压缩后原子写入 spool。
#
# 为什么要在远端落盘：SSH 抖动或 DSH 重启时，本地采样会漏掉这段数据。
# 远端按固定节拍把完整探针输出存档，DSH 之后按文件名里的 UTC 时间补拉即可。
#
# 环境变量：
#   DSH_MONITOR_SPOOL              快照目录（默认 /var/lib/dsh-monitor/spool）
#   DSH_MONITOR_RETENTION_DAYS     保留天数（默认 7）
#   DSH_MONITOR_PROBE              探针脚本路径（默认与本脚本同目录的 remote-probe.sh）
#
# 约束：只用 POSIX sh 与系统自带的 gzip/find；不依赖 Node。
# 产物文件名：snap-YYYYMMDDTHHMMSSmmmZ.txt.gz（UTC，可按字典序排序）。

set -u
umask 077

SPOOL=${DSH_MONITOR_SPOOL:-/var/lib/dsh-monitor/spool}
RETENTION_DAYS=${DSH_MONITOR_RETENTION_DAYS:-7}

HERE=$(CDPATH= cd -P "$(dirname "$0")" && pwd) || exit 1
PROBE=${DSH_MONITOR_PROBE:-$HERE/remote-probe.sh}

case $RETENTION_DAYS in
  ''|*[!0-9]*) RETENTION_DAYS=7 ;;
esac

if [ ! -f "$PROBE" ] || [ ! -r "$PROBE" ]; then
  echo "remote-snapshot: cannot read probe script: $PROBE" >&2
  exit 1
fi

if ! command -v gzip >/dev/null 2>&1; then
  echo "remote-snapshot: gzip is required" >&2
  exit 1
fi

if ! mkdir -p "$SPOOL"; then
  echo "remote-snapshot: cannot create spool directory: $SPOOL" >&2
  exit 1
fi

# 同一时刻只允许一份快照在跑；手动执行和 timer 撞上时后来的直接跳过。
# 没有 flock 的精简系统仍然可以运行，只是少了这层互斥。
if command -v flock >/dev/null 2>&1; then
  exec 9>"$SPOOL/.snapshot.lock" || exit 1
  if ! flock -n 9; then
    echo "remote-snapshot: another snapshot is already running, skipping" >&2
    exit 0
  fi
fi

RAW=
TMP=
cleanup() {
  [ -n "$RAW" ] && rm -f "$RAW"
  [ -n "$TMP" ] && rm -f "$TMP"
}
trap cleanup 0
trap 'exit 1' HUP INT TERM

RAW=$(mktemp "$SPOOL/.raw.XXXXXX") || exit 1
TMP=$(mktemp "$SPOOL/.snap.XXXXXX") || exit 1

# 探针脚本没有 shebang（运行时用 sh -s 喂给远端），这里同样显式用 sh 执行。
if ! sh "$PROBE" > "$RAW"; then
  echo "remote-snapshot: probe failed" >&2
  exit 1
fi

if ! grep -q '===META===' "$RAW"; then
  echo "remote-snapshot: probe output is missing ===META===" >&2
  exit 1
fi

if ! gzip -c "$RAW" > "$TMP"; then
  echo "remote-snapshot: gzip failed" >&2
  exit 1
fi
rm -f "$RAW"
RAW=

if [ ! -s "$TMP" ]; then
  echo "remote-snapshot: compressed snapshot is empty" >&2
  exit 1
fi

# GNU date 支持 %3N 输出毫秒；BusyBox 等不支持时退回秒级时间戳。
STAMP=$(date -u +%Y%m%dT%H%M%S%3NZ 2>/dev/null) || STAMP=
case $STAMP in
  [0-9][0-9][0-9][0-9][0-9][0-9][0-9][0-9]T[0-9][0-9][0-9][0-9][0-9][0-9][0-9][0-9][0-9]Z) ;;
  *) STAMP=$(date -u +%Y%m%dT%H%M%SZ 2>/dev/null) || STAMP= ;;
esac
if [ -z "$STAMP" ]; then
  echo "remote-snapshot: cannot format UTC timestamp" >&2
  exit 1
fi

DEST="$SPOOL/snap-$STAMP.txt.gz"
if ! mv -f "$TMP" "$DEST"; then
  echo "remote-snapshot: cannot move snapshot into place: $DEST" >&2
  exit 1
fi
TMP=

# 只清理本脚本命名的快照，不碰目录里的其他文件。
find "$SPOOL" -maxdepth 1 -type f -name 'snap-*.txt.gz' \
  -mtime +"$RETENTION_DAYS" -exec rm -f {} + 2>/dev/null || true

printf '%s\n' "$DEST"
