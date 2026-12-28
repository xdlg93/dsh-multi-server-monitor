#!/bin/sh
# 一条命令完成远端定时缓存的传输、解包和系统级 systemd timer 安装。
#
# 在监控主机（运行 DSH 的机器）终端执行：
#   sudo sh scripts/install-remote-cache.sh <hosts.json 里的主机名>
#
# 脚本从 $DSH_HOME/dsh-multi-server-monitor/hosts.json 读取该主机的
# SSH 地址、端口、用户、私钥路径、spoolDir、retentionDays、intervalSeconds，
# 把远端需要的脚本和 systemd 模板通过 SSH 传到 /tmp，再调用远端安装脚本
# 以 sudo 安装系统级 timer。远端 sudo 需要密码时只会有一次交互输入。
#
# 可用覆盖参数：
#   --data-dir DIR        DSH 数据目录（默认 $DSH_HOME/dsh-multi-server-monitor）
#   --interval N          覆盖快照间隔秒数
#   --retention-days N    覆盖远端保留天数
#   --spool DIR           覆盖远端 spool 目录
#   --dry-run             只打印将执行的动作，不连接远端
#   -h, --help

set -eu

HERE=$(CDPATH= cd -P "$(dirname "$0")" && pwd) || exit 1
REPO=$(dirname "$HERE")

usage() {
  cat <<'USAGE'
Usage: sudo sh install-remote-cache.sh HOST_NAME [options]

Install the remote snapshot probe and a system systemd timer on a host that
was already added to the DSH multi-server-monitor panel.

Options:
  --data-dir DIR        DSH data directory (default: $DSH_HOME/dsh-multi-server-monitor)
  --interval N          Snapshot interval in seconds
  --retention-days N    Snapshot retention in days
  --spool DIR           Remote spool directory
  --dry-run             Print the plan without connecting
  -h, --help            Show this help
USAGE
}

die() { printf 'install-remote-cache: %s\n' "$*" >&2; exit 1; }
info() { printf '%s\n' "$*"; }

HOST_NAME=
DATA_DIR=
INTERVAL_OPT=
RETENTION_OPT=
SPOOL_OPT=
DRY_RUN=0

while [ "$#" -gt 0 ]; do
  case "$1" in
    --data-dir) need_value() { [ "$#" -ge 2 ] || die "$1 requires a value"; }; need_value "$@"; DATA_DIR=$2; shift 2 ;;
    --data-dir=*) DATA_DIR=${1#*=}; shift ;;
    --interval) [ "$#" -ge 2 ] || die "--interval requires a value"; INTERVAL_OPT=$2; shift 2 ;;
    --interval=*) INTERVAL_OPT=${1#*=}; shift ;;
    --retention-days) [ "$#" -ge 2 ] || die "--retention-days requires a value"; RETENTION_OPT=$2; shift 2 ;;
    --retention-days=*) RETENTION_OPT=${1#*=}; shift ;;
    --spool) [ "$#" -ge 2 ] || die "--spool requires a value"; SPOOL_OPT=$2; shift 2 ;;
    --spool=*) SPOOL_OPT=${1#*=}; shift ;;
    --dry-run) DRY_RUN=1; shift ;;
    -h|--help) usage; exit 0 ;;
    --) shift; break ;;
    -*) die "unknown argument: $1 (try --help)" ;;
    *)
      [ -z "$HOST_NAME" ] || die "unexpected argument: $1"
      HOST_NAME=$1; shift ;;
  esac
done

[ -n "$HOST_NAME" ] || { usage >&2; exit 2; }

# sudo 会把 HOME 改成 /root；优先按原始调用者的家目录定位 ~/.dsh 和私钥。
if [ -n "${SUDO_USER:-}" ] && [ "$SUDO_USER" != "root" ]; then
  INVOKING_HOME=$(getent passwd "$SUDO_USER" 2>/dev/null | cut -d: -f6 || true)
else
  INVOKING_HOME=${HOME:-}
fi
[ -n "$INVOKING_HOME" ] || INVOKING_HOME=${HOME:-}

if [ -z "$DATA_DIR" ]; then
  if [ -n "${DSH_HOME:-}" ]; then
    DATA_DIR="$DSH_HOME/dsh-multi-server-monitor"
  else
    DATA_DIR="$INVOKING_HOME/.dsh/dsh-multi-server-monitor"
  fi
fi
HOSTS_FILE="$DATA_DIR/hosts.json"
[ -f "$HOSTS_FILE" ] || die "hosts.json not found: $HOSTS_FILE (use --data-dir or run as the DSH user)"

NODE_BIN=${NODE_BIN:-node}
command -v "$NODE_BIN" >/dev/null 2>&1 || die "node not found; set NODE_BIN if it is outside PATH"

# 从 hosts.json 读取主机配置，并安全地输出为 shell 赋值。
HOST_ENV=$(DSH_HOSTS_FILE="$HOSTS_FILE" DSH_HOST_NAME="$HOST_NAME" "$NODE_BIN" -e '
const fs = require("fs");
let data;
try { data = JSON.parse(fs.readFileSync(process.env.DSH_HOSTS_FILE, "utf8")); }
catch (e) { console.error("cannot read hosts.json: " + e.message); process.exit(2); }
const h = (data.hosts || []).find((x) => x.name === process.env.DSH_HOST_NAME);
if (!h) { console.error("host not found: " + process.env.DSH_HOST_NAME); process.exit(2); }
if (h.kind !== "ssh" || !h.ssh || !h.ssh.host) {
  console.error("host is not an SSH host: " + process.env.DSH_HOST_NAME); process.exit(2);
}
const shq = (v) => "\x27" + String(v == null ? "" : v).replace(/\x27/g, "\x27\\\x27\x27") + "\x27";
const out = {
  SSH_HOST: h.ssh.host,
  SSH_PORT: h.ssh.port || 22,
  SSH_USER: h.ssh.user || "",
  SSH_KEY: h.ssh.keyPath || "",
  HOST_LABEL: h.label || h.name,
  SPOOL_DIR: h.spoolDir || "/var/lib/dsh-monitor/spool",
  INTERVAL_SECONDS: h.intervalSeconds || 120,
  RETENTION_DAYS: h.retentionDays || 7,
};
for (const [k, v] of Object.entries(out)) console.log(k + "=" + shq(v));
') || exit 1
eval "$HOST_ENV"
[ -n "${SSH_HOST:-}" ] || die "SSH host is empty in hosts.json"

[ -n "$INTERVAL_OPT" ] && INTERVAL_SECONDS=$INTERVAL_OPT
[ -n "$RETENTION_OPT" ] && RETENTION_DAYS=$RETENTION_OPT
[ -n "$SPOOL_OPT" ] && SPOOL_DIR=$SPOOL_OPT

is_uint() { case "$1" in ''|*[!0-9]*) return 1 ;; *) return 0 ;; esac; }
is_uint "$INTERVAL_SECONDS" && [ "$INTERVAL_SECONDS" -ge 1 ] || die "--interval must be a positive integer"
is_uint "$RETENTION_DAYS" && [ "$RETENTION_DAYS" -ge 1 ] || die "--retention-days must be a positive integer"
case "$SPOOL_DIR" in
  /*|'~/'*) ;;
  *) die "spool directory must be absolute or start with ~/: $SPOOL_DIR" ;;
esac

# hosts.json 中的 ~ 是相对于运行 DSH 的用户，不一定是 sudo 后的 root。
case "$SSH_KEY" in
  '~/'*) SSH_KEY="$INVOKING_HOME/${SSH_KEY#\~/}" ;;
esac

TARGET="$SSH_HOST"
[ -n "${SSH_USER:-}" ] && TARGET="$SSH_USER@$SSH_HOST"
REMOTE_TMP="/tmp/dsh-monitor-install-$$"

SSH_OPTS="-o BatchMode=yes -o StrictHostKeyChecking=accept-new -o ConnectTimeout=15 -o ServerAliveInterval=5"
run_ssh() {
  if [ -n "${SSH_KEY:-}" ]; then
    # shellcheck disable=SC2086
    ssh $SSH_OPTS -p "$SSH_PORT" -i "$SSH_KEY" "$TARGET" "$@"
  else
    # shellcheck disable=SC2086
    ssh $SSH_OPTS -p "$SSH_PORT" "$TARGET" "$@"
  fi
}
run_ssh_tty() {
  if [ -n "${SSH_KEY:-}" ]; then
    # shellcheck disable=SC2086
    ssh -t $SSH_OPTS -p "$SSH_PORT" -i "$SSH_KEY" "$TARGET" "$@"
  else
    # shellcheck disable=SC2086
    ssh -t $SSH_OPTS -p "$SSH_PORT" "$TARGET" "$@"
  fi
}

if [ "$DRY_RUN" -eq 1 ]; then
  info "DRY RUN: target=$TARGET port=$SSH_PORT key=${SSH_KEY:-<ssh default>}"
  info "repo=$REPO data=$DATA_DIR host=$HOST_LABEL"
  info "spool=$SPOOL_DIR interval=${INTERVAL_SECONDS}s retention=${RETENTION_DAYS}d"
  info "remote temp=$REMOTE_TMP"
  info "upload: src/remote-probe.sh scripts/remote-snapshot.sh scripts/install-remote-snapshot.sh systemd/dsh-monitor-snapshot.service systemd/dsh-monitor-snapshot.timer"
  info "install: sudo sh scripts/install-remote-snapshot.sh --probe src/remote-probe.sh --snapshot scripts/remote-snapshot.sh --service systemd/dsh-monitor-snapshot.service --timer systemd/dsh-monitor-snapshot.timer --user <remote-user> --spool '$SPOOL_DIR' --interval '$INTERVAL_SECONDS' --retention-days '$RETENTION_DAYS'"
  exit 0
fi

# 先确认连接和远端登录用户；sudo 密码只在安装阶段通过 ssh -t 交互。
REMOTE_USER=${SSH_USER:-}
if [ -z "$REMOTE_USER" ]; then
  REMOTE_USER=$(run_ssh 'id -un' 2>/dev/null | tr -d '\r\n' || true)
  [ -n "$REMOTE_USER" ] || die "cannot determine remote SSH user; set ssh.user in hosts.json"
fi
case "$REMOTE_USER" in
  ''|*[!A-Za-z0-9_.-]*) die "invalid remote user: $REMOTE_USER" ;;
esac

# 远端 ~ 开头的 spool 按远端登录用户的家目录展开；系统级安装需要绝对路径。
case "$SPOOL_DIR" in
  '~/'*)
    REMOTE_HOME=$(run_ssh 'printf "%s\n" "$HOME"' 2>/dev/null | tr -d '\r\n' || true)
    [ -n "$REMOTE_HOME" ] && SPOOL_DIR="$REMOTE_HOME/${SPOOL_DIR#\~/}"
    ;;
esac
case "$SPOOL_DIR" in
  /*) ;;
  *) die "resolved spool directory is not absolute: $SPOOL_DIR" ;;
esac

for f in \
  "$REPO/src/remote-probe.sh" \
  "$REPO/scripts/remote-snapshot.sh" \
  "$REPO/scripts/install-remote-snapshot.sh" \
  "$REPO/systemd/dsh-monitor-snapshot.service" \
  "$REPO/systemd/dsh-monitor-snapshot.timer"; do
  [ -r "$f" ] || die "missing local file: $f"
done

info "上传脚本到 $TARGET:$REMOTE_TMP ..."
tar -C "$REPO" -cf - \
  src/remote-probe.sh \
  scripts/remote-snapshot.sh \
  scripts/install-remote-snapshot.sh \
  systemd/dsh-monitor-snapshot.service \
  systemd/dsh-monitor-snapshot.timer \
| run_ssh "rm -rf '$REMOTE_TMP' && mkdir -p '$REMOTE_TMP' && tar -C '$REMOTE_TMP' -xf -"

info "在远端以 sudo 安装系统级定时缓存（如提示密码请输入远端 sudo 密码）..."
INSTALL_CMD="cd '$REMOTE_TMP' && sudo sh scripts/install-remote-snapshot.sh \
  --probe src/remote-probe.sh \
  --snapshot scripts/remote-snapshot.sh \
  --service systemd/dsh-monitor-snapshot.service \
  --timer systemd/dsh-monitor-snapshot.timer \
  --user '$REMOTE_USER' \
  --spool '$SPOOL_DIR' \
  --interval '$INTERVAL_SECONDS' \
  --retention-days '$RETENTION_DAYS'"

if ! run_ssh_tty "$INSTALL_CMD"; then
  die "remote installation failed; remote files left at $REMOTE_TMP for inspection"
fi

run_ssh "rm -rf '$REMOTE_TMP'" >/dev/null 2>&1 || true
info "完成：远端定时缓存已安装并启动（spool: $SPOOL_DIR）"
info "如果 DSH 面板里该主机的“远端缓存目录”不是这个路径，请改成一致。"
