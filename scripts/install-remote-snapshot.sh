#!/bin/sh
# 安装远端定时快照：把探针和快照脚本装到目标机，并启用 systemd timer。
#
# 用法（以 SSH 用户直接运行，或 scp 上去后在远端运行）：
#   ./install-remote-snapshot.sh [选项]
#
# 选项：
#   --probe PATH           remote-probe.sh 路径（默认 ../src/remote-probe.sh）
#   --snapshot PATH        remote-snapshot.sh 路径（默认同目录）
#   --service PATH         dsh-monitor-snapshot.service 模板路径
#   --timer PATH           dsh-monitor-snapshot.timer 模板路径
#   --user NAME            运行快照的用户（默认：root 时为 monitor，否则当前用户）
#   --spool DIR            快照目录（默认：用户级 ~/.local/share/dsh-monitor/spool，
#                          系统级 /var/lib/dsh-monitor/spool）
#   --interval SECONDS     快照间隔秒数（默认 120）
#   --retention-days DAYS  快照保留天数（默认 7）
#   -h, --help             显示帮助
#
# 非 root 用户安装为 systemd 用户级 unit（~/.config/systemd/user/）；
# root 安装为系统级 unit（/etc/systemd/system/），需要 --user 指定的用户存在。
# 用户级 timer 在退出登录后要继续运行，需要管理员执行 loginctl enable-linger。

set -eu

HERE=$(CDPATH= cd -P "$(dirname "$0")" && pwd)
REPO=$(dirname "$HERE")

PROBE_SRC=${DSH_MONITOR_PROBE_SRC:-$REPO/src/remote-probe.sh}
SNAPSHOT_SRC=${DSH_MONITOR_SNAPSHOT_SRC:-$HERE/remote-snapshot.sh}
SERVICE_SRC=${DSH_MONITOR_SERVICE_SRC:-$REPO/systemd/dsh-monitor-snapshot.service}
TIMER_SRC=${DSH_MONITOR_TIMER_SRC:-$REPO/systemd/dsh-monitor-snapshot.timer}
INTERVAL=${DSH_MONITOR_INTERVAL_SECONDS:-120}
RETENTION=${DSH_MONITOR_RETENTION_DAYS:-7}
SPOOL_DIR=
USER_EXPLICIT=0

if [ "$(id -u)" -eq 0 ]; then
  TARGET_USER=${DSH_MONITOR_USER:-monitor}
else
  TARGET_USER=$(id -un)
fi

info() { printf '%s\n' "$*"; }
die() { printf 'install-remote-snapshot: %s\n' "$*" >&2; exit 1; }

usage() {
  cat <<EOF
Usage: $0 [options]

Install the remote snapshot probe and a systemd timer that writes gzipped
snapshots into a spool directory.

  --probe PATH           path to remote-probe.sh
  --snapshot PATH        path to remote-snapshot.sh
  --service PATH         path to dsh-monitor-snapshot.service
  --timer PATH           path to dsh-monitor-snapshot.timer
  --user NAME            user that runs the snapshot (default: monitor as root,
                         current user otherwise)
  --spool DIR            spool directory (default: ~/.local/share/dsh-monitor/spool
                         for user installs, /var/lib/dsh-monitor/spool for root)
  --interval SECONDS     snapshot interval in seconds (default: $INTERVAL)
  --retention-days DAYS  snapshots older than this are removed (default: $RETENTION)
  -h, --help             show this help
EOF
}

need_value() {
  [ "$#" -ge 2 ] || die "$1 requires a value"
}

while [ "$#" -gt 0 ]; do
  case $1 in
    --probe)
      need_value "$@"; PROBE_SRC=$2; shift 2 ;;
    --probe=*)
      PROBE_SRC=${1#*=}; shift ;;
    --snapshot)
      need_value "$@"; SNAPSHOT_SRC=$2; shift 2 ;;
    --snapshot=*)
      SNAPSHOT_SRC=${1#*=}; shift ;;
    --service)
      need_value "$@"; SERVICE_SRC=$2; shift 2 ;;
    --service=*)
      SERVICE_SRC=${1#*=}; shift ;;
    --timer)
      need_value "$@"; TIMER_SRC=$2; shift 2 ;;
    --timer=*)
      TIMER_SRC=${1#*=}; shift ;;
    --user|--target-user)
      need_value "$@"; TARGET_USER=$2; USER_EXPLICIT=1; shift 2 ;;
    --user=*|--target-user=*)
      TARGET_USER=${1#*=}; USER_EXPLICIT=1; shift ;;
    --spool|--spool-dir)
      need_value "$@"; SPOOL_DIR=$2; shift 2 ;;
    --spool=*|--spool-dir=*)
      SPOOL_DIR=${1#*=}; shift ;;
    --interval|--interval-seconds)
      need_value "$@"; INTERVAL=$2; shift 2 ;;
    --interval=*|--interval-seconds=*)
      INTERVAL=${1#*=}; shift ;;
    --retention-days|--retention)
      need_value "$@"; RETENTION=$2; shift 2 ;;
    --retention-days=*|--retention=*)
      RETENTION=${1#*=}; shift ;;
    -h|--help)
      usage; exit 0 ;;
    --)
      shift; break ;;
    *)
      die "unknown argument: $1 (try --help)" ;;
  esac
done
[ "$#" -eq 0 ] || die "unexpected argument: $1"

is_uint() {
  case $1 in
    ''|*[!0-9]*) return 1 ;;
    *) return 0 ;;
  esac
}

is_uint "$INTERVAL" && [ "$INTERVAL" -ge 1 ] || die "--interval must be a positive integer (seconds)"
is_uint "$RETENTION" && [ "$RETENTION" -ge 1 ] || die "--retention-days must be a positive integer"

for f in "$PROBE_SRC" "$SNAPSHOT_SRC" "$SERVICE_SRC" "$TIMER_SRC"; do
  [ -f "$f" ] && [ -r "$f" ] || die "cannot read: $f"
done

if [ "$(id -u)" -eq 0 ]; then
  MODE=system
  case $TARGET_USER in
    ''|*[!A-Za-z0-9_.-]*) die "invalid user name: $TARGET_USER" ;;
  esac
  if ! id -u "$TARGET_USER" >/dev/null 2>&1; then
    if [ "$USER_EXPLICIT" -eq 0 ] && [ "$TARGET_USER" = monitor ]; then
      command -v useradd >/dev/null 2>&1 || \
        die "user monitor does not exist and useradd is unavailable; pass --user"
      NOLOGIN=$(command -v nologin 2>/dev/null || echo /usr/sbin/nologin)
      useradd --system --home-dir /var/lib/dsh-monitor --shell "$NOLOGIN" \
        --no-create-home "$TARGET_USER" || die "failed to create user: $TARGET_USER"
      info "created system user: $TARGET_USER"
    else
      die "user does not exist: $TARGET_USER (create it first or pass an existing --user)"
    fi
  fi
  TARGET_GROUP=$(id -gn "$TARGET_USER")
  LIB_DIR=/usr/local/lib/dsh-monitor
  SPOOL_DEFAULT=/var/lib/dsh-monitor/spool
  UNIT_DIR=/etc/systemd/system
  STATE_MODE=755
else
  MODE=user
  CURRENT_USER=$(id -un)
  if [ "$TARGET_USER" != "$CURRENT_USER" ]; then
    die "non-root install is per-user: current user is $CURRENT_USER; run as $TARGET_USER or use root"
  fi
  HOME_DIR=${HOME:-}
  if [ -z "$HOME_DIR" ]; then
    HOME_DIR=$(getent passwd "$CURRENT_USER" 2>/dev/null | cut -d: -f6 || true)
  fi
  [ -n "$HOME_DIR" ] || die "HOME is not set"
  case $HOME_DIR in
    /*) ;;
    *) die "HOME must be an absolute path: $HOME_DIR" ;;
  esac
  TARGET_USER=$CURRENT_USER
  LIB_DIR=$HOME_DIR/.local/lib/dsh-monitor
  SPOOL_DEFAULT=$HOME_DIR/.local/share/dsh-monitor/spool
  UNIT_DIR=${XDG_CONFIG_HOME:-$HOME_DIR/.config}/systemd/user
  STATE_MODE=700
fi

SPOOL_DIR=${SPOOL_DIR:-$SPOOL_DEFAULT}
case $SPOOL_DIR in
  /*) ;;
  *) die "spool directory must be an absolute path: $SPOOL_DIR" ;;
esac

command -v systemctl >/dev/null 2>&1 || die "systemctl not found; this installer configures systemd units"
if [ "$MODE" = system ] && [ ! -d /run/systemd/system ]; then
  die "systemd is not running on this host"
fi

umask 022

[ -d "$LIB_DIR" ] || { mkdir -p "$LIB_DIR" || die "cannot create: $LIB_DIR"; chmod 755 "$LIB_DIR"; }

STATE_DIR=$(dirname "$SPOOL_DIR")
if [ ! -d "$STATE_DIR" ]; then
  mkdir -p "$STATE_DIR" || die "cannot create: $STATE_DIR"
  chmod "$STATE_MODE" "$STATE_DIR" || true
fi
if [ ! -d "$SPOOL_DIR" ]; then
  mkdir -p "$SPOOL_DIR" || die "cannot create: $SPOOL_DIR"
fi
chmod 700 "$SPOOL_DIR" || die "cannot chmod: $SPOOL_DIR"
if [ "$MODE" = system ]; then
  chown "$TARGET_USER:$TARGET_GROUP" "$SPOOL_DIR" || die "cannot chown: $SPOOL_DIR"
fi

[ -d "$UNIT_DIR" ] || mkdir -p "$UNIT_DIR" || die "cannot create: $UNIT_DIR"

copy_file() {
  src=$1
  dst=$2
  mode=$3
  if [ -e "$dst" ] && [ "$src" -ef "$dst" ]; then
    chmod "$mode" "$dst" || die "cannot chmod: $dst"
  else
    install -m "$mode" "$src" "$dst" || die "cannot install: $dst"
  fi
}

copy_file "$PROBE_SRC" "$LIB_DIR/remote-probe.sh" 755
copy_file "$SNAPSHOT_SRC" "$LIB_DIR/remote-snapshot.sh" 755

# systemd 单元值里转义反斜杠、双引号和 % 说明符。
sd_escape() {
  printf '%s' "$1" | awk '
    BEGIN { ORS = "" }
    {
      n = length($0)
      for (i = 1; i <= n; i++) {
        c = substr($0, i, 1)
        if (c == "\\" || c == "\"") printf "\\%s", c
        else if (c == "%") printf "%%"
        else printf "%s", c
      }
    }'
}

SERVICE_TMP=$(mktemp) || die "mktemp failed"
TIMER_TMP=$(mktemp) || die "mktemp failed"
trap 'rm -f "$SERVICE_TMP" "$TIMER_TMP"' 0

EXEC_VALUE=$(sd_escape "$LIB_DIR/remote-snapshot.sh")
SPOOL_VALUE=$(sd_escape "$SPOOL_DIR")
USER_VALUE=$(sd_escape "$TARGET_USER")
RET_VALUE=$(sd_escape "$RETENTION")
MODE_VALUE=$MODE
export EXEC_VALUE SPOOL_VALUE USER_VALUE RET_VALUE MODE_VALUE

awk '
  BEGIN {
    exe = ENVIRON["EXEC_VALUE"]
    spool = ENVIRON["SPOOL_VALUE"]
    user = ENVIRON["USER_VALUE"]
    ret = ENVIRON["RET_VALUE"]
    mode = ENVIRON["MODE_VALUE"]
  }
  /^ExecStart=/ {
    print "ExecStart=\"" exe "\""
    next
  }
  /^User=/ {
    if (mode == "system") print "User=" user
    next
  }
  /^Environment="?DSH_MONITOR_SPOOL=/ {
    print "Environment=\"DSH_MONITOR_SPOOL=" spool "\""
    next
  }
  /^Environment="?DSH_MONITOR_RETENTION_DAYS=/ {
    print "Environment=\"DSH_MONITOR_RETENTION_DAYS=" ret "\""
    next
  }
  { print }
' "$SERVICE_SRC" > "$SERVICE_TMP" || die "failed to render service unit"

INTERVAL=$INTERVAL awk '
  /^OnUnitActiveSec=/ {
    print "OnUnitActiveSec=" ENVIRON["INTERVAL"] "s"
    next
  }
  { print }
' "$TIMER_SRC" > "$TIMER_TMP" || die "failed to render timer unit"

SERVICE_DST=$UNIT_DIR/dsh-monitor-snapshot.service
TIMER_DST=$UNIT_DIR/dsh-monitor-snapshot.timer
install -m 644 "$SERVICE_TMP" "$SERVICE_DST" || die "cannot install: $SERVICE_DST"
install -m 644 "$TIMER_TMP" "$TIMER_DST" || die "cannot install: $TIMER_DST"

if [ "$MODE" = system ]; then
  systemctl daemon-reload || die "systemctl daemon-reload failed"
  systemctl start dsh-monitor-snapshot.service || \
    die "snapshot service failed; check: journalctl -u dsh-monitor-snapshot.service -n 30"
  systemctl enable --now dsh-monitor-snapshot.timer || die "cannot enable timer"
else
  if [ -z "${XDG_RUNTIME_DIR:-}" ]; then
    XDG_RUNTIME_DIR=/run/user/$(id -u)
    export XDG_RUNTIME_DIR
  fi
  if ! systemctl --user daemon-reload; then
    # 用户级 systemd 管理器还没起来（常见于从未登录或未开 linger 的账号）。
    # 先把 enable 的软链接放好，并给出启用 linger 后的命令。
    mkdir -p "$UNIT_DIR/timers.target.wants"
    ln -sf "$TIMER_DST" "$UNIT_DIR/timers.target.wants/dsh-monitor-snapshot.timer"
    cat >&2 <<EOF
install-remote-snapshot: cannot reach the user systemd manager.

Files are installed. To activate the timer, enable lingering and reload:
  sudo loginctl enable-linger $TARGET_USER
  systemctl --user daemon-reload
  systemctl --user enable --now dsh-monitor-snapshot.timer
EOF
    exit 1
  fi
  systemctl --user start dsh-monitor-snapshot.service || \
    die "snapshot service failed; check: journalctl --user -u dsh-monitor-snapshot.service -n 30"
  systemctl --user enable --now dsh-monitor-snapshot.timer || \
    die "cannot enable user timer; check: systemctl --user status dsh-monitor-snapshot.timer"
fi

SNAP=
for f in "$SPOOL_DIR"/snap-*.txt.gz; do
  [ -f "$f" ] || continue
  SNAP=$f
  break
done
if [ -z "$SNAP" ] || [ ! -s "$SNAP" ]; then
  die "no snapshot appeared in $SPOOL_DIR; check the service journal"
fi

info "installed probe:    $LIB_DIR/remote-probe.sh"
info "installed snapshot: $LIB_DIR/remote-snapshot.sh"
info "service unit:       $SERVICE_DST"
info "timer unit:         $TIMER_DST"
info "spool:              $SPOOL_DIR"
info "interval/retention: ${INTERVAL}s / ${RETENTION} days"
info "latest snapshot:    $SNAP"

if [ "$MODE" = user ]; then
  LINGER=$(loginctl show-user "$TARGET_USER" -p Linger --value 2>/dev/null || true)
  if [ "$LINGER" != "yes" ]; then
    info ""
    info "NOTE: without lingering the user timer stops when you log out:"
    info "  sudo loginctl enable-linger $TARGET_USER"
  fi
fi
