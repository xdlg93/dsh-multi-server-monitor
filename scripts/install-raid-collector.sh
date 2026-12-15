#!/bin/sh
# 安装 MegaRAID 状态采集（root 定时任务），让 DSH 插件能读到 RAID 健康。
#
# 用法：
#   sudo ./scripts/install-raid-collector.sh
#
# 做四件事：
#   1. 检查 StorCLI 是否存在
#   2. 把 dsh-raid-collect.sh 装到 /usr/local/sbin/
#   3. 装定时任务：有 systemd 用 timer，没有就退回 cron
#   4. 立刻跑一次，产出 /run/dsh-raid/ 下的状态文件
#
# 为什么必须 root：storcli 通过 /dev/megaraid_sas_ioctl_node 与控制器通信，
# 该节点的 open() 要求 root。把用户加进 disk 组只能过权限位，过不了驱动里的检查。
#
# 卸载：
#   systemd：sudo systemctl disable --now dsh-raid-collect.timer
#            sudo rm /etc/systemd/system/dsh-raid-collect.{service,timer}
#   cron：   sudo rm /etc/cron.d/dsh-raid-collect
#   然后：   sudo rm /usr/local/sbin/dsh-raid-collect.sh
#            sudo systemctl daemon-reload
#            sudo rm -rf /run/dsh-raid

set -eu

HERE=$(cd "$(dirname "$0")" && pwd)
REPO=$(dirname "$HERE")

if [ "$(id -u)" -ne 0 ]; then
  echo "需要 root：sudo $0" >&2
  exit 1
fi

STORCLI=/opt/MegaRAID/storcli/storcli64
if [ ! -x "$STORCLI" ]; then
  echo "没找到 $STORCLI" >&2
  echo >&2
  echo "先装 StorCLI，再回来跑这个脚本。StorCLI 从服务器/RAID 卡厂商的下载页取：" >&2
  echo "  ASUS PIKE 系列：https://www.asus.com.cn/support/  → 搜 PIKE，选 驱动程序和工具软件 → Utilities" >&2
  echo "  Broadcom/LSI：  https://support.broadcom.com/  → 搜 storcli" >&2
  echo >&2
  echo "装完确认 /opt/MegaRAID/storcli/storcli64 存在即可。" >&2
  exit 1
fi

echo "1/4 安装采集脚本到 /usr/local/sbin/dsh-raid-collect.sh"
install -m 755 "$REPO/scripts/dsh-raid-collect.sh" /usr/local/sbin/dsh-raid-collect.sh

echo "2/4 配置定时任务"
if command -v systemctl >/dev/null 2>&1 && [ -d /run/systemd/system ]; then
  install -m 644 "$REPO/systemd/dsh-raid-collect.service" /etc/systemd/system/dsh-raid-collect.service
  install -m 644 "$REPO/systemd/dsh-raid-collect.timer" /etc/systemd/system/dsh-raid-collect.timer
  systemctl daemon-reload
  systemctl enable --now dsh-raid-collect.timer
  SCHEDULER="systemd timer（每 2 分钟）"
  # 有 systemd 时清掉可能存在的 cron 条目，避免两套同时跑
  rm -f /etc/cron.d/dsh-raid-collect 2>/dev/null || true
else
  # 容器、精简系统等没有 systemd 的环境，退回 cron
  if ! command -v cron >/dev/null 2>&1 && ! command -v crond >/dev/null 2>&1 \
     && ! pgrep -x cron >/dev/null 2>&1 && ! pgrep -x crond >/dev/null 2>&1; then
    echo "  既没有 systemd 也没有 cron，无法配置定时任务。" >&2
    echo "  请手动加一条 crontab（root）：" >&2
    echo "    */2 * * * * /usr/local/sbin/dsh-raid-collect.sh" >&2
    SCHEDULER="未配置（需要手动加 cron）"
  else
    cat > /etc/cron.d/dsh-raid-collect <<'CRON'
# MegaRAID 状态采集，供 DSH 的 dsh-multi-server-monitor 插件读取
SHELL=/bin/sh
PATH=/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin
*/2 * * * * root /usr/local/sbin/dsh-raid-collect.sh >/dev/null 2>&1
CRON
    chmod 644 /etc/cron.d/dsh-raid-collect
    SCHEDULER="cron（每 2 分钟）"
  fi
fi

echo "3/4 立即采集一次"
if command -v systemctl >/dev/null 2>&1 && [ -d /run/systemd/system ]; then
  systemctl start dsh-raid-collect.service
else
  /usr/local/sbin/dsh-raid-collect.sh
fi

echo "4/4 检查结果"
sleep 1
if [ -s /run/dsh-raid/c0 ]; then
  echo
  echo "完成。状态文件："
  ls -l /run/dsh-raid/
  echo
  echo "控制器：$(grep -m1 -iE '^(Product Name|Model) *=' /run/dsh-raid/c0 | head -1 || echo '(未识别)')"
  echo "定时器：$SCHEDULER"
  echo
  echo "插件会在下一轮采集（约 1 分钟）读到数据。"
else
  echo
  echo "采集没有产出内容。排查：" >&2
  if command -v systemctl >/dev/null 2>&1; then
    echo "  journalctl -u dsh-raid-collect.service -n 20" >&2
  fi
  echo "  /opt/MegaRAID/storcli/storcli64 /c0 show | head -20" >&2
  exit 1
fi
