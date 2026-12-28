/**
 * 解析 remote-probe.sh 的输出，还原成本地采集器读到的那些数据结构。
 *
 * 远端脚本只负责把 /proc 和 /sys 的内容「搬回来并聚合」，一切判断都在这里做：
 * 解析是本模块的纯函数，可以拿真实输出当固定样本做回归测试，
 * 不需要一台真的远程机器。
 */

/** 把脚本输出切成 { TAG: 文本 }。缺失的段落不出现在结果里。 */
export function splitSections(text) {
  const out = {}
  if (typeof text !== 'string') return out
  let cur = null
  let buf = []
  for (const line of text.split('\n')) {
    const m = line.match(/^===([A-Z]+)===$/)
    if (m) {
      if (cur) out[cur] = buf.join('\n')
      cur = m[1]
      buf = []
      continue
    }
    if (cur) buf.push(line)
  }
  if (cur) out[cur] = buf.join('\n')
  return out
}

const num = (x) => {
  const n = Number(x)
  return Number.isFinite(n) ? n : null
}

/** META：时间戳（毫秒）、核数、内存总量、能力开关。 */
export function parseMeta(section) {
  const lines = (section || '').split('\n').map((l) => l.trim())
  const [
    tsRaw, ncpuRaw, memKbRaw, cgRaw, psiRaw, nvidiaRaw, dockerRaw,
    vnFlag, vnVersionLine, vnIfLine, vnDefIface,
  ] = lines
  let ts = num(tsRaw)
  // 老版本 date 不支持 %3N 时只给秒，换算成毫秒
  if (ts !== null && ts < 1e11) ts *= 1000
  const vnstatAvailable = vnFlag === '1'
  const vm = /vnstat\s+([0-9][0-9A-Za-z.\-]*)/i.exec(vnVersionLine || '')
  const ifLine = (vnIfLine || '').replace(/^Available interfaces:\s*/i, '')
  const interfaces = ifLine ? ifLine.split(/\s+/).filter(Boolean) : []
  const defIface = String(vnDefIface || '').trim()
  return {
    ts_ms: ts,
    ncpu: num(ncpuRaw) || 0,
    mem_total_bytes: (num(memKbRaw) || 0) * 1024,
    cgroup_v2: cgRaw === '1',
    psi: psiRaw === '1',
    nvidia: nvidiaRaw === '1',
    docker: dockerRaw === '1',
    vnstat: {
      available: vnstatAvailable,
      version: vm ? vm[1] : null,
      interfaces,
      default_interface: /^[A-Za-z0-9_.:-]{1,32}$/.test(defIface) ? defIface : '',
    },
  }
}

/**
 * PROCS：每行 pid|starttime|comm|ppid|ticks|rss_pages|unit[|count]
 *
 * 普通进程已经在远端按名字合并成一行，count 是合并的进程数。
 * 这里把它们展开成「一条代表记录 + 累计值」，与本地扫描出的进程列表形状一致，
 * 让 attribute.js 完全不用区分数据来自本地还是远程。
 */
export function parseProcs(section) {
  const procs = []
  for (const line of (section || '').split('\n')) {
    if (!line) continue
    const f = line.split('|')
    if (f.length < 7) continue
    const count = f.length >= 8 ? num(f[7]) : null
    const p = {
      pid: num(f[0]),
      starttime: num(f[1]) || 0,
      comm: f[2],
      ppid: num(f[3]) || 0,
      utime: num(f[4]) || 0,
      stime: 0,
      ticks: num(f[4]) || 0,
      rss_pages: num(f[5]) || 0,
      unit: f[6],
      proc_count: count || 1,
    }
    if (p.pid === null) continue
    procs.push(p)
  }
  return procs
}

/**
 * 把远端聚合后的进程行还原成 attribute.js 期待的 unit → 累计值。
 *
 * 远端已经算好 unit 归属，这里直接按 unit 汇总，不再走 cgroupUnit。
 * 返回 Map<unitKey, { ticks, rss_pages, pids, members, proc_count }>。
 */
export function aggregateRemoteProcs(procs) {
  const units = new Map()
  for (const p of procs) {
    const key = p.unit
    let u = units.get(key)
    if (!u) {
      u = { unit: key, ticks: 0, rss_pages: 0, pids: [], members: [], proc_count: 0 }
      units.set(key, u)
    }
    u.ticks += p.ticks
    u.rss_pages += p.rss_pages
    u.proc_count += p.proc_count || 1
    if (u.pids.length < 12) u.pids.push(p.pid)
    u.members.push([p.pid, p.ppid])
  }
  return units
}

/** CPU：/proc/stat 第一行。 */
export function parseCpu(section) {
  const line = (section || '').split('\n')[0]
  if (!line || !line.startsWith('cpu')) return null
  const parts = line.trim().split(/\s+/)
  const fields = ['user', 'nice', 'system', 'idle', 'iowait', 'irq', 'softirq', 'steal', 'guest', 'guest_nice']
  const out = {}
  fields.forEach((k, i) => { out[k] = Number(parts[i + 1]) || 0 })
  return out
}

/** LOAD：/proc/loadavg。 */
export function parseLoad(section) {
  if (!section || !section.trim()) {
    return { load1: null, load5: null, load15: null, procs_running: null, procs_total: null }
  }
  const parts = section.trim().split(/\s+/)
  const frac = parts[3] || ''
  let running = null
  let total = null
  if (frac.includes('/')) {
    const [a, b] = frac.split('/').map(Number)
    running = a
    total = b
  }
  return {
    load1: num(parts[0]),
    load5: num(parts[1]),
    load15: num(parts[2]),
    procs_running: running,
    procs_total: total,
  }
}

/** PSI：三段用 @@ 分隔。 */
export function parsePsi(section) {
  const [cpu, memory, io] = (section || '').split('@@')
  const one = (block) => {
    for (const line of (block || '').split('\n')) {
      if (!line.startsWith('some')) continue
      const out = {}
      for (const tok of line.trim().split(/\s+/).slice(1)) {
        const [k, v] = tok.split('=')
        out[k] = Number(v)
      }
      return out
    }
    return null
  }
  return { cpu: one(cpu), memory: one(memory), io: one(io) }
}

/** MEM：/proc/meminfo → 与 collector.readMemInfo 相同的形状。 */
export function parseMemInfo(section) {
  if (!section) return null
  const kv = {}
  for (const line of section.split('\n')) {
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

/** MOUNTS：/proc/mounts 原文。 */
export function parseMounts(section) {
  return section || ''
}

/**
 * DF：容量行 D|mount|dev|bytes|used|avail，inode 行 I|mount|total|free。
 *
 * 换算成 statfs 的字段名（blocks/bfree/bavail/bsize/files/ffree），
 * 这样 collector.readDisks 对本地和远程只有一条代码路径。
 */
export function parseDf(section) {
  const byMount = new Map()
  const bytesToBlocks = (b) => Math.round((num(b) || 0) / 512)
  for (const line of (section || '').split('\n')) {
    if (!line) continue
    const f = line.split('|')
    if (f[0] === 'I') {
      if (f.length < 4) continue
      const m = byMount.get(f[1]) || {}
      m.files = num(f[2]) || 0
      m.ffree = num(f[3]) || 0
      byMount.set(f[1], m)
      continue
    }
    if (f[0] !== 'D' || f.length < 6) continue
    const total = num(f[3]) || 0
    const used = num(f[4]) || 0
    const avail = num(f[5]) || 0
    byMount.set(f[1], {
      blocks: bytesToBlocks(total),
      bfree: bytesToBlocks(total - used),
      bavail: bytesToBlocks(avail),
      bsize: 512,
      ...(byMount.get(f[1]) || {}),
    })
  }
  return byMount
}

/** DISKSTATS / NETDEV / SNMP 都是原文，交给 collector 里已有的解析函数。 */
export const rawSection = (section) => (section || null)

/** CGROUPS：id|memory.current|inactive_file。 */
export function parseCgroups(section) {
  const out = new Map()
  for (const line of (section || '').split('\n')) {
    if (!line) continue
    const [id, cur, inact] = line.split('|')
    if (!id) continue
    out.set(id, {
      memory_current: num(cur) || 0,
      memory_inactive_file: num(inact) || 0,
      memory_used: Math.max(0, (num(cur) || 0) - (num(inact) || 0)),
    })
  }
  return out
}

/** GPU：nvidia-smi 两段，用 @@ 分隔。 */
export function parseGpu(section) {
  const [gpuPart, procPart] = (section || '').split('@@')
  const numOr = (x) => {
    const n = Number(String(x).trim())
    return Number.isFinite(n) ? n : null
  }
  const gpus = []
  for (const line of (gpuPart || '').split('\n')) {
    if (!line.trim()) continue
    const f = line.split(',').map((s) => s.trim())
    // 驱动没加载时 nvidia-smi 会把报错打到 stdout，首列不是数字就不是 GPU 行
    if (!/^\d+$/.test(f[0])) continue
    if (f.length < 9) continue
    gpus.push({
      index: Number(f[0]),
      uuid: f[1],
      name: f[2],
      util_pct: numOr(f[3]),
      mem_used_mb: numOr(f[4]),
      mem_total_mb: numOr(f[5]),
      temp_c: numOr(f[6]),
      power_w: numOr(f[7]),
      power_limit_w: numOr(f[8]),
      clock_sm_mhz: numOr(f[9]),
      clock_mem_mhz: numOr(f[10]),
      mem_used_pct: numOr(f[4]) !== null && numOr(f[5])
        ? Math.round(numOr(f[4]) * 10000 / numOr(f[5])) / 100
        : null,
      power_pct: numOr(f[7]) !== null && numOr(f[8])
        ? Math.round(numOr(f[7]) * 10000 / numOr(f[8])) / 100
        : null,
    })
  }
  const procs = []
  for (const line of (procPart || '').split('\n')) {
    if (!line.trim()) continue
    const f = line.split(',').map((s) => s.trim())
    if (f.length < 3) continue
    const pid = Number(f[1])
    const mem = Number(f[2])
    if (!Number.isFinite(pid) || !Number.isFinite(mem)) continue
    procs.push({ gpu_uuid: f[0], pid, mem_mb: mem })
  }
  return { gpus, procs }
}

/** DOCKER：id|name|image|status。 */
export function parseDocker(section) {
  const out = []
  for (const line of (section || '').split('\n')) {
    if (!line.trim()) continue
    const f = line.split('|')
    if (f.length < 4) continue
    out.push({ id: f[0], name: f[1], image: f[2], status: f[3] })
  }
  return out
}

/** META 里的能力开关 → 与 SshHost 原来写入 host.caps 的形状保持一致。 */
export function capabilitiesFromMeta(meta = {}) {
  const ncpu = Number(meta.ncpu)
  const memTotal = Number(meta.mem_total_bytes)
  return {
    nvidia: Boolean(meta.nvidia),
    docker: Boolean(meta.docker),
    vnstat: meta.vnstat || { available: false, version: null, interfaces: [], default_interface: '' },
    cgroup_v2: Boolean(meta.cgroup_v2),
    psi: Boolean(meta.psi),
    ncpu: Number.isFinite(ncpu) ? ncpu : 0,
    mem_total_bytes: Number.isFinite(memTotal) ? memTotal : 0,
    platform: 'linux',
    // 远端按登录用户身份跑脚本；非 root 读不到 smaps_rollup，只能用 RSS
    can_pss: false,
  }
}

/**
 * 一次性把 remote-probe.sh 的原始输出解析成 SshHost.snap 的形状，并附带 caps。
 * 纯函数：不发起 SSH、不访问文件系统，供实时采集和离线回放共用。
 * 缺少 META 段（或输入不是文本）时返回 null。
 */
export function parseRemoteSnapshot(text, options = {}) {
  if (typeof text !== 'string') return null
  const sections = splitSections(text)
  if (!sections.META) return null
  const meta = parseMeta(sections.META)
  return {
    at: Number.isFinite(options.now) ? options.now : Date.now(),
    meta,
    sections,
    cpu: parseCpu(sections.CPU),
    load: parseLoad(sections.LOAD),
    psi: parsePsi(sections.PSI),
    mem: parseMemInfo(sections.MEM),
    mounts: parseMounts(sections.MOUNTS),
    df: parseDf(sections.DF),
    diskstats: sections.DISKSTATS || null,
    netdev: sections.NETDEV || null,
    snmp: sections.SNMP || null,
    procs: parseProcs(sections.PROCS),
    cgroups: parseCgroups(sections.CGROUPS),
    gpu: parseGpu(sections.GPU),
    docker: parseDocker(sections.DOCKER),
    caps: capabilitiesFromMeta(meta),
  }
}
