# 远程采集脚本：在目标机上执行，输出一段用 ===TAG=== 分隔的文本。
#
# 为什么是一整个脚本而不是逐文件 cat：本机 4000 个进程光 /proc/*/stat 就 700 KB，
# 每个文件一次 SSH 往返要几百次、几十秒。这里在远端用 awk 聚合成十几 KB 再传回来。
#
# 约束：
#   - 只用 POSIX sh 和 awk，目标机上什么都不用装。
#   - 只读：不写文件、不杀进程、不改配置。
#   - 缺什么就少输出什么段落，由解析端容错。

EMIT() { printf '===%s===\n' "$1"; }

EMIT META
date +%s%3N 2>/dev/null || echo $(($(date +%s) * 1000))
nproc 2>/dev/null || grep -c '^processor' /proc/cpuinfo 2>/dev/null || echo 0
awk '/^MemTotal:/{print $2; exit}' /proc/meminfo 2>/dev/null || echo 0
if [ -r /sys/fs/cgroup/cgroup.controllers ]; then echo 1; else echo 0; fi
if [ -r /proc/pressure/memory ]; then echo 1; else echo 0; fi
if command -v nvidia-smi >/dev/null 2>&1; then echo 1; else echo 0; fi
if command -v docker >/dev/null 2>&1; then echo 1; else echo 0; fi
if command -v vnstat >/dev/null 2>&1; then
  printf '1\n'
  printf '%s\n' "$(LC_ALL=C vnstat --version 2>/dev/null | head -1)"
  printf '%s\n' "$(LC_ALL=C vnstat --iflist 2>/dev/null | head -1)"
  printf '%s\n' "$(ip -o route show default 2>/dev/null | awk '{print $5; exit}')"
else
  printf '0\n\n\n\n'
fi

EMIT CPU
head -1 /proc/stat 2>/dev/null

EMIT LOAD
cat /proc/loadavg 2>/dev/null

EMIT PSI
cat /proc/pressure/cpu 2>/dev/null
printf '@@\n'
cat /proc/pressure/memory 2>/dev/null
printf '@@\n'
cat /proc/pressure/io 2>/dev/null

EMIT MEM
cat /proc/meminfo 2>/dev/null

EMIT MOUNTS
cat /proc/mounts 2>/dev/null

# 容量：df -P 保证一行一个挂载点，-B1 统一成字节。
# 输出 mount|dev|blocks|used|avail，另用 I| 前缀给 inode。
EMIT DF
if command -v df >/dev/null 2>&1; then
  # df 只列出它认为「该展示」的挂载点，/tmp 这种 bind mount 会被去重掉；
  # 所以显式把 /proc/mounts 里每个真实块设备的挂载点再问一遍。
  # 行格式：D|mount|dev|bytes|used|avail  和  I|mount|inodes|ifree
  awk '$1 ~ /^\/dev\// { print $2 }' /proc/mounts 2>/dev/null | while IFS= read -r m; do
    printf '%s\n' "$(printf '%b' "$m")"
  done | xargs -r df -P -B1 2>/dev/null | awk '
    NR > 1 {
      mnt = $6
      for (i = 7; i <= NF; i++) mnt = mnt " " $i
      printf "D|%s|%s|%s|%s|%s\n", mnt, $1, $2, $3, $4
    }'
  awk '$1 ~ /^\/dev\// { print $2 }' /proc/mounts 2>/dev/null | while IFS= read -r m; do
    printf '%s\n' "$(printf '%b' "$m")"
  done | xargs -r df -P -i 2>/dev/null | awk '
    NR > 1 {
      mnt = $6
      for (i = 7; i <= NF; i++) mnt = mnt " " $i
      printf "I|%s|%s|%s\n", mnt, $2, $4
    }'
fi

EMIT DISKSTATS
cat /proc/diskstats 2>/dev/null

EMIT NETDEV
cat /proc/net/dev 2>/dev/null

EMIT SNMP
grep '^Tcp:' /proc/net/snmp 2>/dev/null

# 进程：每行 pid|starttime|comm|ppid|ticks|rss_pages|unit
#
# 一次 awk 读完所有 /proc/[0-9]*/stat，不按进程 fork：
# 4000 个进程逐个 awk 要 4000 次 fork，比读文件本身还贵。
# 每个文件第一行插一条 "@@<pid>@@<cgroup>"，awk 读到它就切换当前进程。
EMIT PROCS
#
# 一次 awk 读完所有 /proc/[0-9]*/stat，不按进程 fork：
# 4000 个进程逐个 fork 要十秒以上，比读文件本身还贵。
# 每个文件第一行插一条 "@@<pid>@@<cgroup>"，awk 读到它就切换当前进程。
# cgroup 用 shell 内建 read 读取，省掉每个进程一次 sed/head 的 fork。
{
  for d in /proc/[0-9]*; do
    [ -r "$d/stat" ] || continue
    pid=${d#/proc/}
    cg=/
    while IFS= read -r line; do
      case $line in
        0::*) cg=${line#0::}; break ;;
      esac
    done < "$d/cgroup" 2>/dev/null
    printf '@@%s@@%s\n' "$pid" "$cg"
    cat "$d/stat" 2>/dev/null
  done
} | awk '
  /^@@/ {
    s = substr($0, 3)
    i = index(s, "@@")
    pid = substr(s, 1, i - 1)
    cg = substr(s, i + 2)
    next
  }
  {
    # comm 里可能有空格和括号（如 "0 (kworker/0:1)"），从第一个 "(" 到最后一个 ")" 取。
    a = index($0, "(")
    lp = 0
    for (i = length($0); i > 0; i--) if (substr($0, i, 1) == ")") { lp = i; break }
    if (a == 0 || lp <= a) next
    comm = substr($0, a + 1, lp - a - 1)
    n = split(substr($0, lp + 2), f, " ")
    if (n < 22) next
    if (f[1] == "Z") next
    ticks = f[12] + f[13]
    if (match(cg, /docker-[0-9a-f]+\.scope/)) {
      unit = "container:" substr(cg, RSTART + 7, RLENGTH - 13)
    } else if (match(cg, /\/[^\/]+\.service$/)) {
      unit = "service:" substr(cg, RSTART + 1, RLENGTH - 1)
    } else if (match(cg, /\/[^\/]+\.scope$/)) {
      unit = "scope:" substr(cg, RSTART + 1, RLENGTH - 1)
    } else {
      unit = "proc:" comm
    }
    # 普通进程按名字合并后再输出：本机 3500 个普通进程占了 PROCS 段 95% 的体积，
    # 而看板只展示前 20 个 unit，逐个传行没有意义。
    # 聚合行格式：main_pid|0|comm|0|ticks|rss|unit|进程数
    # 内核线程（ppid=2）不占用户 CPU，看板也归因不到具体服务，直接丢弃。
    if (substr(unit, 1, 5) == "proc:") {
      if (f[2] != "2") {
        if (!(unit in agg_ticks)) { agg_ticks[unit] = 0; agg_rss[unit] = 0; agg_cnt[unit] = 0 }
        agg_ticks[unit] += ticks
        agg_rss[unit] += f[22]
        agg_cnt[unit] += 1
        if (!(unit in agg_pid) || pid + 0 < agg_pid[unit]) agg_pid[unit] = pid + 0
      }
    } else {
      print pid "|" f[20] "|" comm "|" f[2] "|" ticks "|" f[22] "|" unit
    }
  }
  END {
    # 主进程取同组最小 pid：父进程总先于子进程创建，与本地 GPU 归因同一套近似
    for (k in agg_ticks) print agg_pid[k] "|0|" substr(k, 6) "|0|" agg_ticks[k] "|" agg_rss[k] "|" k "|" agg_cnt[k]
  }'

# 容器 cgroup：id|memory.current|inactive_file
EMIT CGROUPS
if [ -r /sys/fs/cgroup/cgroup.controllers ]; then
  for d in /sys/fs/cgroup/system.slice/docker-*.scope /sys/fs/cgroup/docker-*.scope; do
    [ -r "$d/memory.current" ] || continue
    id=$(basename "$d")
    id=${id#docker-}
    id=${id%.scope}
    cur=$(cat "$d/memory.current" 2>/dev/null)
    inact=$(awk '/^inactive_file /{print $2; exit}' "$d/memory.stat" 2>/dev/null)
    printf '%s|%s|%s\n' "$id" "${cur:-0}" "${inact:-0}"
  done
fi

EMIT GPU
# 装了 nvidia-smi 不等于有可用 GPU：驱动没加载时它会打印报错并以非零退出，
# 直接跑会让整条 ssh 命令失败，SSH 客户端于是把已经收完的 stdout 整个丢掉。
# 所以先确认真的能拿到数据，失败就当没有 GPU。
#
# 注意 nvidia-smi 在驱动没加载时会把报错打到 **stdout** 并以 0 退出，
# 所以光看退出码和 stderr 都拦不住，只能检查首行是不是数字。
if command -v nvidia-smi >/dev/null 2>&1; then
  gpu_out=$(nvidia-smi --query-gpu=index,uuid,name,utilization.gpu,memory.used,memory.total,temperature.gpu,power.draw,power.limit,clocks.sm,clocks.mem --format=csv,noheader,nounits 2>/dev/null)
  case "$gpu_out" in
    [0-9]*) ;;
    *) gpu_out= ;;
  esac
  if [ -n "$gpu_out" ]; then
    printf '%s\n' "$gpu_out"
    printf '@@\n'
    nvidia-smi --query-compute-apps=gpu_uuid,pid,used_memory --format=csv,noheader,nounits 2>/dev/null || true
  fi
fi

EMIT DOCKER
if command -v docker >/dev/null 2>&1; then
  docker ps --no-trunc --format '{{.ID}}|{{.Names}}|{{.Image}}|{{.Status}}' 2>/dev/null || true
fi

# 最后一行命令的退出码会成为整条 ssh 的退出码。
# 非零会让 SSH 客户端判定失败并丢弃全部输出，所以脚本末尾显式归零：
# 个别段落失败（没有 GPU、docker 权限不足）不该让整份采样作废。
exit 0
