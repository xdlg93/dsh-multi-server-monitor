/**
 * 主机指标采集：CPU、负载、PSI、内存、磁盘、磁盘 IO、网络、GPU。
 *
 * 设计约束：
 *   - 只用 Node 内置模块，不引入任何依赖（DSH 本身就是 Node 环境）。
 *   - 只读：不写 /proc、不杀进程、不重启服务。
 *   - 所有读取失败都返回 null 而不是抛错，缺什么就少什么，
 *     这样在容器、虚拟机、无 GPU 的机器上都能跑。
 *   - 不直接碰文件系统：一切通过传入的 host（见 host.js）读写，
 *     同一套解析代码因此对本地和远程都成立。
 */

import { totalmem, freemem } from 'node:os'
import { aggregateRemoteProcs } from './remote-parse.js'


// ---------------------------------------------------------------------------
// CPU
// ---------------------------------------------------------------------------

const CPU_FIELDS = [
  'user', 'nice', 'system', 'idle', 'iowait',
  'irq', 'softirq', 'steal', 'guest', 'guest_nice',
]

/** 解析 /proc/stat 第一行。 */
export async function readCpuStat(host) {
  if (host.snap) return host.snap.cpu
  const text = await host.read('/proc/stat')
  if (!text) return null
  const line = text.split('\n')[0]
  const parts = line.trim().split(/\s+/)
  if (parts[0] !== 'cpu') return null
  const values = parts.slice(1).map(Number)
  const out = {}
  CPU_FIELDS.forEach((k, i) => { out[k] = values[i] || 0 })
  return out
}

/** 两次采样差分 → 各状态百分比。 */
export function cpuDelta(prev, cur) {
  if (!prev || !cur) return null
  const d = {}
  let total = 0
  for (const k of CPU_FIELDS) {
    d[k] = (cur[k] || 0) - (prev[k] || 0)
    // guest 已计入 user，避免重复统计
    if (k !== 'guest' && k !== 'guest_nice') total += d[k]
  }
  if (total <= 0) return null
  const idleAll = d.idle + d.iowait
  const pct = (v) => Math.round(v * 10000 / total) / 100
  return {
    util: pct(total - idleAll),
    user: pct(d.user - d.guest),
    system: pct(d.system),
    iowait: pct(d.iowait),
    steal: pct(d.steal),
  }
}

/** 负载与运行中进程数。 */
export async function readLoad(host) {
  if (host.snap) return host.snap.load
  const text = await host.read('/proc/loadavg')
  // 负载只从 /proc/loadavg 取：os.loadavg() 读的是本机，对远程主机没有意义。
  let l1 = null
  let l5 = null
  let l15 = null
  let running = null
  let total = null
  if (text) {
    const parts = text.trim().split(/\s+/)
    const num = (x) => (Number.isFinite(Number(x)) ? Number(x) : null)
    l1 = num(parts[0])
    l5 = num(parts[1])
    l15 = num(parts[2])
    const frac = parts[3] || ''
    if (frac.includes('/')) {
      const [a, b] = frac.split('/').map(Number)
      running = a
      total = b
    }
  }
  return { load1: l1, load5: l5, load15: l15, procs_running: running, procs_total: total }
}

// ---------------------------------------------------------------------------
// 压力（PSI）
// ---------------------------------------------------------------------------

/** /proc/pressure/{cpu,memory,io} 的 some 行。老内核没有这个文件，返回 null。 */
export async function readPressure(host, kind) {
  if (host.snap) return host.snap.psi?.[kind] ?? null
  const text = await host.read(`/proc/pressure/${kind}`)
  if (!text) return null
  for (const line of text.split('\n')) {
    if (!line.startsWith('some')) continue
    const out = {}
    for (const tok of line.trim().split(/\s+/).slice(1)) {
      const [k, v] = tok.split('=')
      out[k] = k.startsWith('avg') ? Number(v) : Number(v)
    }
    return out
  }
  return null
}

export async function readAllPressure(host) {
  const [cpu, memory, io] = await Promise.all([
    readPressure(host, 'cpu'), readPressure(host, 'memory'), readPressure(host, 'io'),
  ])
  return { cpu, memory, io }
}

// ---------------------------------------------------------------------------
// 内存
// ---------------------------------------------------------------------------

export async function readMemInfo(host) {
  if (host.snap) return host.snap.mem
  const text = await host.read('/proc/meminfo')
  if (!text) {
    // 非 Linux（macOS 等）退化到 os 模块
    const t = totalmem()
    const f = freemem()
    return {
      total: t, avail: f, used_pct: Math.round((t - f) * 10000 / t) / 100,
      swap_used_pct: null, cached_pct: null, source: 'os',
    }
  }
  const kv = {}
  for (const line of text.split('\n')) {
    const idx = line.indexOf(':')
    if (idx < 0) continue
    const key = line.slice(0, idx).trim()
    const val = Number(line.slice(idx + 1).trim().split(/\s+/)[0])
    if (Number.isFinite(val)) kv[key] = val
  }
  const total = (kv.MemTotal || 0) * 1024
  const avail = (kv.MemAvailable ?? kv.MemFree ?? 0) * 1024
  const swapTotal = (kv.SwapTotal || 0) * 1024
  const swapFree = (kv.SwapFree || 0) * 1024
  return {
    total,
    avail,
    used_pct: total > 0 ? Math.round((total - avail) * 10000 / total) / 100 : null,
    swap_used_pct: swapTotal > 0
      ? Math.round((swapTotal - swapFree) * 10000 / swapTotal) / 100
      : null,
    cached_pct: total > 0
      ? Math.round(((kv.Cached || 0) + (kv.SReclaimable || 0)) * 10000 / total) / 100
      : null,
    source: 'meminfo',
  }
}

// ---------------------------------------------------------------------------
// 磁盘容量
// ---------------------------------------------------------------------------

const SKIP_FS = new Set([
  'tmpfs', 'devtmpfs', 'squashfs', 'overlay', 'proc', 'sysfs', 'cgroup', 'cgroup2',
  'devpts', 'securityfs', 'debugfs', 'tracefs', 'pstore', 'bpf', 'autofs',
  'hugetlbfs', 'mqueue', 'configfs', 'fusectl', 'efivarfs', 'ramfs', 'nsfs',
  'binfmt_misc', 'rpc_pipefs', 'nfsd',
])

/** 判断 diskstats 里的名字是不是分区（nvme0n1 是盘、nvme0n1p1 是分区）。 */
export function isPartition(name) {
  // NVMe / MMC：盘名本身带数字，分区用 p 分隔
  if (/^nvme\d+n\d+p\d+$/.test(name)) return true
  if (/^mmcblk\d+p\d+$/.test(name)) return true
  // 整盘名：nvme0n1、mmcblk0、sda、vda、hdb
  if (/^nvme\d+n\d+$/.test(name)) return false
  if (/^mmcblk\d+$/.test(name)) return false
  if (/^(sd|vd|xvd|hd)[a-z]+$/.test(name)) return false
  // 传统命名：sda1、vda2、hdb3 是分区
  if (/^(sd|vd|xvd|hd)[a-z]+\d+$/.test(name)) return true
  return false
}

/** /dev/nvme0n1p2 → nvme0n1；/dev/sda1 → sda。 */
export function blockDeviceName(dev) {
  const base = String(dev).split('/').pop().split('[')[0]
  let m = base.match(/^(nvme\d+n\d+)p\d+$/)
  if (m) return m[1]
  m = base.match(/^(mmcblk\d+)p\d+$/)
  if (m) return m[1]
  m = base.match(/^([a-z]+)\d+$/)
  if (m) return m[1]
  return base
}

/** 把 statfs 形状的容量数据转成一条磁盘记录；总量为 0 时返回 null。 */
function diskRecord(mount, dev, fstype, st) {
  const bsize = st.bsize || 4096
  const total = st.blocks * bsize
  if (!(total > 0)) return null
  const used = (st.blocks - st.bfree) * bsize
  const avail = st.bavail * bsize
  return {
    mount,
    dev,
    block_dev: blockDeviceName(dev),
    fstype,
    total_bytes: total,
    used_bytes: used,
    avail_bytes: avail,
    used_pct: used + avail > 0 ? Math.round(used * 10000 / (used + avail)) / 100 : null,
    inode_pct: st.files > 0
      ? Math.round((st.files - st.ffree) * 10000 / st.files) / 100
      : null,
    // 展示过滤：EFI 这类几百 MiB 的分区永远用不到 5%，
    // 列出来只是噪音，但它仍然参与合计和阈值判定。
    // 用「占总容量 0.1% 以下」判断而不是固定 1 GiB：
    // 1 GiB 的阈值在 30 TiB 的机器上会把 EFI 也算进去，
    // 用比例则与机器规模无关。
    minor: false,
  }
}

/**
 * 逐挂载点容量。
 *
 * 口径与 df 一致：已用 = blocks - bfree（含 root 保留块），
 * 使用率 = 已用 / (已用 + 可用)。用 f_bavail 算已用会偏高约 2%。
 */
export async function readDisks(host) {
  // 远程快照里 mounts 字段只用来判定「哪些挂载点要报」，容量数据在 df 里；
  // 这里不能直接当 /proc/mounts 文本解析。
  const text = host.snap ? null : await host.read('/proc/mounts')
  const out = []
  const seen = new Set()
  if (host.snap) {
    // 远程：采集脚本已经按 /proc/mounts 里的真实块设备逐个 df 过，
    // 容量与 inode 都在 df 里，这里只需按同一套过滤规则挑出来。
    for (const line of (host.snap.mounts || '').split('\n')) {
      const parts = line.trim().split(/\s+/)
      if (parts.length < 3) continue
      const dev = parts[0]
      const mount = parts[1].replace(/\\040/g, ' ')
      const fstype = parts[2]
      if (SKIP_FS.has(fstype) || !dev.startsWith('/dev/')) continue
      if (seen.has(mount)) continue
      seen.add(mount)
      const st = host.snap.df.get(mount)
      if (!st) continue
      out.push(diskRecord(mount, dev, fstype, st))
    }
    out.sort((a, b) => a.mount.localeCompare(b.mount))
    return out
  }
  if (!text) return []
  for (const line of text.split('\n')) {
    const parts = line.trim().split(/\s+/)
    if (parts.length < 3) continue
    const dev = parts[0]
    const mount = parts[1].replace(/\\040/g, ' ')
    const fstype = parts[2]
    if (SKIP_FS.has(fstype) || !dev.startsWith('/dev/')) continue
    if (seen.has(mount)) continue
    seen.add(mount)
    let st = null
    try {
      st = await host.statfs(mount)
    } catch {
      st = null
    }
    // df 在某些挂载点上可能没有输出（例如已卸载或权限不足），跳过而不是崩
    if (!st) continue
    const rec = diskRecord(mount, dev, fstype, st)
    if (rec) out.push(rec)
  }
  out.sort((a, b) => a.mount.localeCompare(b.mount))
  // 按「占总容量比例」标记小分区：0.1% 以下视为展示噪音。
  // 30 TiB 的机器上 1 GiB 的 EFI 是 0.003%，会被过滤；
  // 500 GiB 的机器上同样 1 GiB 是 0.2%，会保留。
  const totalAll = out.reduce((a, d) => a + (d.total_bytes || 0), 0)
  if (totalAll > 0) {
    for (const d of out) d.minor = (d.total_bytes || 0) / totalAll < 0.001
  }
  return out
}

// ---------------------------------------------------------------------------
// 磁盘 IO
// ---------------------------------------------------------------------------

export async function readDiskStats(host) {
  const text = host.snap ? host.snap.diskstats : await host.read('/proc/diskstats')
  if (!text) return {}
  const out = {}
  for (const line of text.split('\n')) {
    const f = line.trim().split(/\s+/)
    if (f.length < 14) continue
    const name = f[2]
    if (/^(loop|ram|dm-|sr)/.test(name) || isPartition(name)) continue
    out[name] = {
      reads: Number(f[3]),
      rbytes: Number(f[5]) * 512,
      writes: Number(f[7]),
      wbytes: Number(f[9]) * 512,
      io_ms: Number(f[12]),
    }
  }
  return out
}

export function diskIoDelta(prev, cur, elapsed) {
  if (!prev || !cur || elapsed <= 0) return {}
  const out = {}
  for (const [name, c] of Object.entries(cur)) {
    const p = prev[name]
    if (!p) continue
    const rd = c.reads - p.reads
    const wr = c.writes - p.writes
    const ioMs = c.io_ms - p.io_ms
    const ops = rd + wr
    out[name] = {
      read_bps: Math.max(0, Math.round((c.rbytes - p.rbytes) / elapsed)),
      write_bps: Math.max(0, Math.round((c.wbytes - p.wbytes) / elapsed)),
      iops: Math.round(ops / elapsed * 10) / 10,
      await_ms: ops > 0 ? Math.round(ioMs / ops * 100) / 100 : 0,
      util: Math.min(100, Math.round(ioMs * 10000 / (elapsed * 1000)) / 100),
    }
  }
  return out
}

// ---------------------------------------------------------------------------
// 网络
// ---------------------------------------------------------------------------

/** 虚拟网卡：容器、网桥、veth 等。物理网卡用于阈值判定，虚拟网卡只做参考。 */
export const VIRTUAL_IFACE = /^(lo|docker|br-|veth|virbr|tun|tap|dummy|bond|kube|flannel|cali)/

export async function readNetDev(host) {
  const text = host.snap ? host.snap.netdev : await host.read('/proc/net/dev')
  if (!text) return {}
  const out = {}
  for (const line of text.split('\n').slice(2)) {
    const idx = line.indexOf(':')
    if (idx < 0) continue
    const name = line.slice(0, idx).trim()
    const f = line.slice(idx + 1).trim().split(/\s+/)
    if (f.length < 16) continue
    out[name] = {
      rx_bytes: Number(f[0]), rx_packets: Number(f[1]),
      rx_errs: Number(f[2]), rx_drop: Number(f[3]),
      tx_bytes: Number(f[8]), tx_packets: Number(f[9]),
      tx_errs: Number(f[10]), tx_drop: Number(f[11]),
    }
  }
  return out
}

export async function readTcpCounters(host) {
  const text = host.snap ? host.snap.snmp : await host.read('/proc/net/snmp')
  if (!text) return null
  let header = null
  const out = {}
  for (const line of text.split('\n')) {
    if (!line.startsWith('Tcp:')) continue
    const cols = line.slice(4).trim().split(/\s+/)
    if (header === null) {
      header = cols
      continue
    }
    for (let i = 0; i < header.length && i < cols.length; i += 1) {
      const v = Number(cols[i])
      if (Number.isFinite(v)) out[header[i]] = v
    }
    header = null
  }
  return Object.keys(out).length ? out : null
}

export function netDelta(prev, cur, elapsed) {
  if (!prev || !cur || elapsed <= 0) return {}
  const out = {}
  for (const [name, c] of Object.entries(cur)) {
    const p = prev[name]
    if (!p) continue
    out[name] = {
      rx_bps: Math.max(0, Math.round((c.rx_bytes - p.rx_bytes) / elapsed)),
      tx_bps: Math.max(0, Math.round((c.tx_bytes - p.tx_bytes) / elapsed)),
      rx_pps: Math.max(0, Math.round((c.rx_packets - p.rx_packets) / elapsed)),
      tx_pps: Math.max(0, Math.round((c.tx_packets - p.tx_packets) / elapsed)),
      rx_errs_delta: Math.max(0, c.rx_errs - p.rx_errs),
      tx_errs_delta: Math.max(0, c.tx_errs - p.tx_errs),
      rx_drop_delta: Math.max(0, c.rx_drop - p.rx_drop),
      tx_drop_delta: Math.max(0, c.tx_drop - p.tx_drop),
    }
  }
  return out
}

// ---------------------------------------------------------------------------
// GPU（可选，没有 nvidia-smi 就返回空数组）
// ---------------------------------------------------------------------------

export async function hasNvidiaSmi(host) {
  const out = await host.exec(['sh', '-c', 'command -v nvidia-smi'], 3000)
  return Boolean(out && out.trim())
}

export async function readGpus(host) {
  if (host.snap) return host.snap.gpu.gpus
  const q = 'index,uuid,name,utilization.gpu,memory.used,memory.total,'
    + 'temperature.gpu,power.draw,power.limit,clocks.sm,clocks.mem'
  const text = await host.exec(['nvidia-smi', `--query-gpu=${q}`, '--format=csv,noheader,nounits'])
  if (!text) return []
  const num = (x) => {
    const n = Number(String(x).trim())
    return Number.isFinite(n) ? n : null
  }
  const out = []
  for (const line of text.trim().split('\n')) {
    const f = line.split(',').map((s) => s.trim())
    if (f.length < 9) continue
    const used = num(f[4])
    const total = num(f[5])
    const power = num(f[7])
    const limit = num(f[8])
    out.push({
      index: num(f[0]),
      uuid: f[1],
      name: f[2],
      util_pct: num(f[3]),
      mem_used_mb: used,
      mem_total_mb: total,
      mem_used_pct: used !== null && total ? Math.round(used * 10000 / total) / 100 : null,
      temp_c: num(f[6]),
      power_w: power,
      power_limit_w: limit,
      power_pct: power !== null && limit ? Math.round(power * 10000 / limit) / 100 : null,
    })
  }
  return out
}

/** GPU 计算进程 → 每卡每 pid 的显存占用。 */
export async function readGpuProcs(host) {
  if (host.snap) return host.snap.gpu.procs
  const text = await host.exec([
    'nvidia-smi', '--query-compute-apps=gpu_uuid,pid,used_memory',
    '--format=csv,noheader,nounits',
  ])
  if (!text) return []
  const out = []
  for (const line of text.trim().split('\n')) {
    const f = line.split(',').map((s) => s.trim())
    if (f.length < 3) continue
    const pid = Number(f[1])
    const mem = Number(f[2])
    if (!Number.isFinite(pid) || !Number.isFinite(mem)) continue
    out.push({ gpu_uuid: f[0], pid, mem_mb: mem })
  }
  return out
}

/** nvidia-smi pmon：每卡每进程的 SM 利用率（需要一次约 1 秒的采样）。 */
export async function readGpuPmon(host) {
  // 远程快照里不含 pmon：它要单独跑一次 nvidia-smi，而 SM 利用率已经由
  // --query-gpu 给到每张卡的粒度，逐进程的 SM 占比对归因不关键。
  if (host.snap) return []
  const text = await host.exec(['nvidia-smi', 'pmon', '-c', '1'], 15000)
  if (!text) return []
  const out = []
  for (const line of text.split('\n')) {
    if (line.startsWith('#') || !line.trim()) continue
    const f = line.trim().split(/\s+/)
    if (f.length < 9) continue
    const gpu = Number(f[0])
    const pid = Number(f[1])
    if (!Number.isFinite(gpu) || !Number.isFinite(pid) || pid < 0) continue
    const n = (x) => (x === '-' ? null : Number(x))
    out.push({ index: gpu, pid, sm_pct: n(f[3]), mem_pct: n(f[4]) })
  }
  return out
}
