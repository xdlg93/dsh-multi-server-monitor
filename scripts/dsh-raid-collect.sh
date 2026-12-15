#!/bin/sh
# 以 root 运行，把 MegaRAID 的状态落到 /run/dsh-raid/，供 DSH 插件读取。
#
# 为什么要单独一个 root 任务：
#   storcli 通过 /dev/megaraid_sas_ioctl_node 与控制器通信，该节点的 open()
#   要求 root 权限——即使把用户加进 disk 组也只能过权限位，过不了驱动里的检查。
#   而 DSH 服务带 NoNewPrivileges=true，插件里调 sudo 同样不行。
#   所以让 root 定时把结果写出来，插件只读文件，不需要任何特权。
#
# 只写原始输出，不做解析：解析逻辑统一放在插件的 src/raid.js，
# 那里有测试，也避免在 shell 里做 JSON 转义。
#
# 输出（全部 0644，目录 0755）：
#   /run/dsh-raid/c0      storcli /c0 show all
#   /run/dsh-raid/vall    storcli /c0/vall show
#   /run/dsh-raid/eall    storcli /c0/eall/sall show
#   /run/dsh-raid/at      采集时刻（毫秒时间戳）

set -u

DIR=/run/dsh-raid
STORCLI=${DSH_RAID_STORCLI:-/opt/MegaRAID/storcli/storcli64}

# 没装 storcli 就安静退出：普通用户不该因为这个 unit 失败而看到告警
[ -x "$STORCLI" ] || exit 0

mkdir -p "$DIR" || exit 0
chmod 755 "$DIR" 2>/dev/null || true

TMP="$DIR/.tmp.$$"
rm -rf "$TMP"
mkdir -p "$TMP" || exit 0

# 每条命令独立失败：某一段读不到不影响其他段
"$STORCLI" /c0 show all       > "$TMP/c0"   2>/dev/null || true
"$STORCLI" /c0/vall show      > "$TMP/vall" 2>/dev/null || true
"$STORCLI" /c0/eall/sall show > "$TMP/eall" 2>/dev/null || true
date +%s%3N                   > "$TMP/at"   2>/dev/null || true

chmod 644 "$TMP"/* 2>/dev/null || true

# 逐文件替换：读端任何时刻看到的都是完整文件，不会读到写了一半的内容
for f in c0 vall eall at; do
  [ -f "$TMP/$f" ] && mv -f "$TMP/$f" "$DIR/$f" 2>/dev/null
done
rm -rf "$TMP" 2>/dev/null || true

exit 0
