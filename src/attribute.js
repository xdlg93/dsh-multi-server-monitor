/**
 * 归因：超阈值时到底是谁干的。
 *
 * 归因对象统一抽象为 unit，三类：
 *   container:<名字>    Docker 容器（走 cgroup）
 *   service:<名字>      systemd 服务
 *   proc:<进程名>       普通进程（按进程名合并同名进程）
 *
 * 三个必须避开的坑（都是实测踩出来的）：
 *   1. ps 的 %CPU 是进程生命周期平均值，归因会严重失真 → 必须自己读
 *      /proc/[pid]/stat 的 utime+stime 做差分。
 *   2. 进程 RSS 会把共享内存重复计数（vLLM 4 个 worker 各显示 105 GB，
 *      合计远超物理内存）→ 进程内存优先用 PSS，容器用 cgroup。
 *   3. cgroup memory.current 含 page cache → 必须减掉 inactive_file。
 *
 * 所有读取都走传入的 host（见 host.js），所以同一套归因对本地和远程都成立。
 */

import { readdir } from 'node:fs/promises'
import { aggregateRemoteProcs } from './remote-parse.js'

const HZ = 100  // /proc/[pid]/stat 的时钟频率，Linux 固定为 100

/** 读一个进程的 stat。comm 可能含空格和括号，从最后一个 ')' 之后切。 */
export async function readProcStat(host, pid) {
  const text = await host.read(`/proc/${pid}/stat`)
  if (!text) return null
  const lp = text.lastIndexOf(')')
  if (lp < 0) return null
  const comm = text.slice(text.indexOf('(') + 1, lp)
  const f = text.slice(lp + 2).trim().split(/\s+/)
  if (f.length < 22) return null
  const state = f[0]
  if (state === 'Z') return null  // 僵尸进程不占资源
  return {
    pid,
    comm,
    state,
    ppid: Number(f[1]),
    utime: Number(f[11]),
    stime: Number(f[12]),
    num_threads: Number(f[17]),
    starttime: Number(f[19]),
    rss_pages: Number(f[21]),
  }
}

/** 扫一遍 /proc，拿到所有进程的 CPU 累计时间。 */
export async function scanProcesses(host) {
  // 远程快照里已经聚合过：每个 unit 一行，带 ticks / rss / 主进程 pid。
  if (host.snap) {
    const out = []
    for (const [unit, u] of aggregateRemoteProcs(host.snap.procs)) {
      const p = u.members[0] || [null, 0]
      // 容器与服务逐个进程输出：它们通常只有几十个，而 GPU 归因要按 pid 反查 unit。
      // 只有普通进程（数量上千、看板只展示前 20）才在远端合并成一行。
      if (!unit.startsWith('proc:')) {
        for (const pid of u.pids) {
          out.push({
            pid,
            ppid: pid === p[0] ? p[1] : 0,
            starttime: 0,
            comm: unit.slice(unit.indexOf(':') + 1),
            utime: u.ticks,
            stime: 0,
            rss_pages: u.rss_pages,
            num_threads: 1,
            unit,
            proc_count: 1,
          })
        }
        continue
      }
      out.push({
        pid: p[0],
        ppid: p[1],
        starttime: 0,
        comm: unit.slice(unit.indexOf(':') + 1),
        utime: u.ticks,
        stime: 0,
        rss_pages: u.rss_pages,
        num_threads: 1,
        unit,
        proc_count: u.proc_count,
      })
    }
    return out
  }
  const entries = await host.listDir('/proc')
  if (!entries) return []
  const pids = entries.filter((e) => /^\d+$/.test(e))
  const results = await Promise.all(pids.map((p) => readProcStat(host, Number(p))))
  return results.filter(Boolean)
}

/** 读进程所属的 cgroup v2 路径。 */
export async function readCgroupPath(host, pid) {
  if (host.snap) return null   // 远程的 unit 归属已由采集脚本算好
  const text = await host.read(`/proc/${pid}/cgroup`)
  if (!text) return null
  for (const line of text.split('\n')) {
    if (line.startsWith('0::')) return line.slice(3).trim() || '/'
  }
  return null
}

const CONTAINER_RE = /docker-([0-9a-f]{64})\.scope/

/** cgroup 路径 → { type, name }。 */
export function cgroupUnit(path) {
  if (!path) return { type: 'proc', name: 'unknown' }
  const m = path.match(CONTAINER_RE)
  if (m) return { type: 'container', name: m[1] }
  const svc = path.match(/\/([^/]+\.service)$/)
  if (svc) return { type: 'service', name: svc[1] }
  const scope = path.match(/\/([^/]+\.scope)$/)
  if (scope) return { type: 'scope', name: scope[1] }
  return { type: 'proc', name: 'unknown' }
}

/** 读 cgroup 的 cpu/memory/io 计数。不需要 root。 */
export async function readCgroupMetrics(host, cgPath) {
  const base = `/sys/fs/cgroup${cgPath}`
  const cpuStat = await host.read(`${base}/cpu.stat`)
  if (!cpuStat) return null
  const out = {}
  for (const line of cpuStat.split('\n')) {
    const [k, v] = line.trim().split(/\s+/)
    if (k === 'usage_usec' || k === 'user_usec' || k === 'system_usec') {
      const n = Number(v)
      if (Number.isFinite(n)) out[k] = n
    }
  }
  const memCurrent = await host.read(`${base}/memory.current`)
  if (memCurrent !== null) {
    const cur = Number(memCurrent.trim())
    if (Number.isFinite(cur)) {
      out.memory_current = cur
      // 减掉 inactive_file：page cache 不算真实占用
      const memStat = await host.read(`${base}/memory.stat`)
      let inactiveFile = 0
      if (memStat) {
        for (const line of memStat.split('\n')) {
          if (line.startsWith('inactive_file ')) {
            inactiveFile = Number(line.split(/\s+/)[1]) || 0
            break
          }
        }
      }
      out.memory_inactive_file = inactiveFile
      out.memory_used = Math.max(0, cur - inactiveFile)
    }
  }
  const ioStat = await host.read(`${base}/io.stat`)
  if (ioStat) {
    let rbytes = 0
    let wbytes = 0
    for (const line of ioStat.split('\n')) {
      for (const tok of line.trim().split(/\s+/).slice(1)) {
        const [k, v] = tok.split('=')
        const n = Number(v)
        if (!Number.isFinite(n)) continue
        if (k === 'rbytes') rbytes += n
        else if (k === 'wbytes') wbytes += n
      }
    }
    if (rbytes || wbytes) {
      out.io_rbytes = rbytes
      out.io_wbytes = wbytes
    }
  }
  return Object.keys(out).length ? out : null
}

/** 读进程 PSS（kB）。共享内存按比例分摊，是进程级内存最准的口径。需 root。 */
export async function readPss(host, pid) {
  if (host.snap) return null   // 远程一律走 RSS，界面会标注口径
  const text = await host.read(`/proc/${pid}/smaps_rollup`)
  if (!text) return null
  for (const line of text.split('\n')) {
    if (!line.startsWith('Pss:')) continue
    const n = Number(line.split(/\s+/)[1])
    return Number.isFinite(n) ? n : null
  }
  return null
}

/** 列出 Docker 容器（id → 名字/镜像）。没有 docker 返回空。 */
export async function listContainers(host) {
  if (host.snap) return host.snap.docker
  const text = await host.exec([
    'docker', 'ps', '--no-trunc', '--format', '{{.ID}}|{{.Names}}|{{.Image}}|{{.Status}}',
  ], 10000)
  if (!text) return []
  const out = []
  for (const line of text.trim().split('\n')) {
    const f = line.split('|')
    if (f.length < 4) continue
    out.push({ id: f[0], name: f[1], image: f[2], status: f[3] })
  }
  return out
}

/** 'container:abc' → { type: 'container', name: 'abc' }。 */
export function unitParts(key) {
  const s = String(key)
  const i = s.indexOf(':')
  if (i < 0) return { type: 'proc', name: s }
  return { type: s.slice(0, i), name: s.slice(i + 1) }
}

/** 进程身份：pid 会被复用，starttime 不会。 */
export function procKey(p) {
  return `${p.pid}:${p.starttime ?? 0}`
}

/**
 * 按 unit 聚合 CPU。
 *
 * @param {Map<string, object>} prevProcs 上一次的 pid:starttime → stat
 * @param {object[]} curProcs 本次的进程列表
 * @param {number} elapsed 两次采样间隔（秒）
 * @param {number} ncpu 核数
 * @param {Map<number, string>} cgroups pid → cgroup 路径
 */
export function attributeCpu(prevProcs, curProcs, elapsed, ncpu, cgroups) {
  if (elapsed <= 0) return { units: [], top_procs: [], total_cores: 0 }
  const units = new Map()
  const procs = []
  let totalCores = 0

  for (const p of curProcs) {
    // 用 pid + starttime 做身份，而不是只用 pid：
    // 60 秒里 pid 完全可能被复用，只看 pid 会把两个进程的计数相减得出负值。
    const prev = prevProcs.get(procKey(p))
    if (!prev) continue
    const dticks = (p.utime + p.stime) - (prev.utime + prev.stime)
    if (dticks < 0) continue
    const cores = dticks / HZ / elapsed
    totalCores += cores

    // p.unit 存在说明这条记录来自远程快照：远端已经按 unit 合并过，
    // 直接用它，不再靠 cgroup 路径反推。
    let key = p.unit
    if (!key) {
      const { type, name } = cgroupUnit(cgroups.get(p.pid))
      key = type === 'proc' ? `proc:${p.comm}` : `${type}:${name}`
    }
    const { type, name: label } = unitParts(key)
    let u = units.get(key)
    if (!u) {
      u = { unit: key, type, name: label, cpu_cores: 0, proc_count: 0, pids: [], members: [] }
      units.set(key, u)
    }
    u.cpu_cores += cores
    u.proc_count += p.proc_count || 1
    if (u.pids.length < 12) u.pids.push(p.pid)
    // 记下 (pid, ppid)，循环结束后据此挑出主进程
    u.members.push([p.pid, p.ppid])
    procs.push({
      pid: p.pid,
      comm: p.comm,
      cores: Math.round(cores * 1000) / 1000,
      unit: key,
      proc_count: p.proc_count || 1,
    })
  }

  // 主进程 = 组内唯一「父进程不在本组」的那个。
  // 一个服务/容器本来就是一串父子进程，直接给用户一串 PID 没有意义：
  // 他要 kill 的时候只能用最顶层那个，所以这里只留它，其余折叠成 +N。
  for (const u of units.values()) {
    const ids = new Set(u.members.map(([pid]) => pid))
    const roots = u.members.filter(([, ppid]) => !ids.has(ppid)).map(([pid]) => pid)
    u.main_pid = roots.length > 0 ? roots[0] : (u.members[0]?.[0] ?? null)
    delete u.members
  }

  for (const u of units.values()) {
    u.cpu_cores = Math.round(u.cpu_cores * 1000) / 1000
    u.cpu_pct_of_host = ncpu > 0 ? Math.round(u.cpu_cores * 10000 / ncpu) / 100 : null
  }

  return {
    units: [...units.values()].sort((a, b) => b.cpu_cores - a.cpu_cores).slice(0, 20),
    top_procs: procs.sort((a, b) => b.cores - a.cores).slice(0, 15),
    total_cores: Math.round(totalCores * 1000) / 1000,
  }
}

/**
 * 按 unit 聚合内存。
 *
 * 容器用 cgroup memory_used（已减 inactive_file）；
 * 其余在显式要求且主机允许时用 PSS（需 root），否则用 RSS，
 * 并在 source 里标注实际口径，看板据此提示用户。
 */
export async function attributeMemory(host, curProcs, cgroups, options = {}) {
  const usePss = options.pss !== false
  const pageSize = 4096
  const units = new Map()
  const containerCache = new Map()

  for (const p of curProcs) {
    const cg = cgroups.get(p.pid)
    // 远程快照的进程行自带 unit，本地则从 cgroup 路径反推
    const { type, name } = p.unit ? unitParts(p.unit) : cgroupUnit(cg)

    if (type === 'container') {
      const key = `container:${name}`
      let u = containerCache.get(key)
      if (!u) {
        // 远程快照里的容器内存已经按 cgroup 减掉 inactive_file 算好
        const remote = host.snap?.cgroups?.get(name)
        const m = remote ?? (cg ? await readCgroupMetrics(host, cg) : null)
        u = {
          unit: key, type, name,
          mem_bytes: m?.memory_used ?? null,
          source: 'cgroup', proc_count: 0, pids: [], members: [],
        }
        containerCache.set(key, u)
        units.set(key, u)
      }
      u.proc_count += p.proc_count || 1
      if (u.pids.length < 12) u.pids.push(p.pid)
      u.members.push([p.pid, p.ppid])
      continue
    }

    const key = type === 'proc' ? `proc:${p.comm}` : `${type}:${name}`
    let u = units.get(key)
    if (!u) {
      u = {
        unit: key, type,
        name: type === 'proc' ? p.comm : name,
        mem_bytes: 0, source: usePss ? 'pss' : 'rss', proc_count: 0, pids: [], members: [],
      }
      units.set(key, u)
    }
    let bytes = null
    if (usePss) {
      const pss = await readPss(host, p.pid)
      if (pss !== null) bytes = pss * 1024
      else u.source = 'rss'
    }
    if (bytes === null) bytes = p.rss_pages * pageSize
    u.mem_bytes += bytes
    u.proc_count += p.proc_count || 1
    if (u.pids.length < 12) u.pids.push(p.pid)
    u.members.push([p.pid, p.ppid])
  }

  // 与 CPU 归因同样的口径：只留最顶层那个进程作为主进程
  for (const u of units.values()) {
    const ids = new Set(u.members.map(([pid]) => pid))
    const roots = u.members.filter(([, ppid]) => !ids.has(ppid)).map(([pid]) => pid)
    u.main_pid = roots.length > 0 ? roots[0] : (u.members[0]?.[0] ?? null)
    delete u.members
  }

  const out = [...units.values()]
  for (const u of out) if (u.mem_bytes === null) u.mem_bytes = 0
  return out.sort((a, b) => b.mem_bytes - a.mem_bytes).slice(0, 20)
}

/** GPU 进程 → unit，含每卡 SM 利用率与显存。 */
export function attributeGpu(gpuProcs, pmon, gpus, cgroups, pidUnits) {
  const uuidToIdx = new Map(gpus.map((g) => [g.uuid, g.index]))
  const smByPid = new Map()
  for (const r of pmon) {
    if (r.sm_pct !== null && r.sm_pct !== undefined) smByPid.set(r.pid, r.sm_pct)
  }
  const units = new Map()
  for (const r of gpuProcs) {
    // 远程快照不带逐 pid 的 cgroup 路径，unit 由进程表直接给出；
    // 本地没有 pidUnits，退回按 cgroup 反推。
    const { type, name } = pidUnits?.has(r.pid)
      ? unitParts(pidUnits.get(r.pid))
      : cgroupUnit(cgroups.get(r.pid))
    const key = type === 'proc' ? `proc:${name}` : `${type}:${name}`
    let u = units.get(key)
    if (!u) {
      u = {
        unit: key, type, name,
        gpu_mem_mb: 0, gpu_indexes: new Set(), sm_pct_max: 0, pids: [],
      }
      units.set(key, u)
    }
    u.gpu_mem_mb += r.mem_mb
    const idx = uuidToIdx.get(r.gpu_uuid)
    if (idx !== undefined) u.gpu_indexes.add(idx)
    const sm = smByPid.get(r.pid)
    if (sm !== null && sm !== undefined) u.sm_pct_max = Math.max(u.sm_pct_max, sm)
    if (u.pids.length < 8) u.pids.push(r.pid)
  }
  return [...units.values()]
    .map((u) => ({
      ...u,
      gpu_indexes: [...u.gpu_indexes].sort(),
      gpu_mem_mb: Math.round(u.gpu_mem_mb * 10) / 10,
      // GPU 进程列表里没有 ppid，用最小 PID 近似主进程：
      // 父进程总是先于子进程创建，所以最小 PID 通常就是入口。
      main_pid: u.pids.length > 0 ? Math.min(...u.pids) : null,
    }))
    .sort((a, b) => b.gpu_mem_mb - a.gpu_mem_mb)
    .slice(0, 15)
}

/** 把容器 64 位 id 换成可读名字，并补上镜像。 */
export function resolveContainerNames(collections, containers) {
  const byId = new Map(containers.map((c) => [c.id, c]))
  for (const coll of collections) {
    for (const u of coll) {
      if (u.type !== 'container') continue
      const c = byId.get(u.name)
      if (c) {
        u.name = c.name
        u.image = c.image
      } else {
        u.name = String(u.name).slice(0, 12)
      }
    }
  }
}
